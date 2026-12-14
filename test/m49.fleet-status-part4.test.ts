/**
 * m49.fleet-status-part4.test.ts — M49: fleet control plane + observability (part 4).
 *
 * Parallel half of test/m49.fleet-status.test.ts so Windows Fast Gate executes
 * both halves concurrently in separate Vitest workers within the 8-minute cap.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import type { AshlrConfig, DaemonTick, EngineId, Goal, WorkItem } from '../src/core/types.js';
import {
  buildAutoMergeCanaryPromotionReadiness,
  buildFleetStatus,
  buildRepairHandoffRolloutStatus,
  repairHandoffProjectionTick,
  buildSkillCorpusReadiness,
  projectPostMergeComposite,
  type FleetStatus,
  type FleetReadinessSourceQuality,
} from '../src/core/fleet/status.js';
import { cmdFleet, formatFleetStatus } from '../src/cli/fleet.js';
import { buildProposalFunnelObservability } from '../src/core/fleet/proposal-funnel-observability.js';
import { buildFleetLaneLocks } from '../src/core/fleet/lane-lock.js';
import { buildContextEfficiencyStatus } from '../src/core/fleet/context-efficiency.js';
import { ROUTER_POLICY_VERSION } from '../src/core/learning/causal.js';
import {
  fleetQuotaReservationPath,
  recordUse,
  reserveFleetQuotaUse,
} from '../src/core/fleet/quota.js';
import { setKill } from '../src/core/sandbox/policy.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';
import { buildAutonomyEvidencePack, persistAutonomyEvidencePack } from '../src/core/autonomy/evidence-pack.js';
import { evaluateAutonomyPolicy } from '../src/core/autonomy/policy.js';
import { createProposal, setStatus } from '../src/core/inbox/store.js';
import { assurePrivateStoragePath } from '../src/core/util/private-storage.js';
import {
  hashDiff,
  signJudgeAttestation,
  signLocalMergeIntent,
  signLocalRealizedMergeReceipt,
  signProvenance,
} from '../src/core/foundry/provenance.js';
import {
  dispatchProductionRunStatusForOutcome,
  recordDispatchProduction as recordDispatchProductionRaw,
  type DispatchProductionEvent,
} from '../src/core/fleet/dispatch-production-ledger.js';
import { recordDispatchManifest } from '../src/core/fleet/dispatch-manifest.js';
import { recordBestOfN } from '../src/core/fleet/best-of-n-ledger.js';
import {
  agentActionsDir,
  recordAgentAction,
  type AgentActionEvent,
} from '../src/core/fleet/agent-action-ledger.js';
import { recordDecision } from '../src/core/fleet/decisions-ledger.js';
import { recordOutcome } from '../src/core/fleet/worked-ledger.js';
import {
  generatedRepairCooldownKey,
  generatedRepairDispatchState,
  recordGeneratedRepairLifecycle,
} from '../src/core/fleet/generated-repair-lifecycle.js';
import * as fleetRouter from '../src/core/fleet/router.js';
import {
  LEARNED_ROUTING_MIN_SAMPLES,
  recommendRoute,
} from '../src/core/run/learned-router.js';
import {
  readRepairHandoffs,
  recordRepairHandoffs,
} from '../src/core/fleet/repair-handoff-journal.js';
import { workItemObjectiveHash } from '../src/core/fleet/work-item-objective.js';
import {
  readSkillUseEvents,
  recordSkillCard,
  recordSkillUseEvent,
  sanitizeSkillCard,
} from '../src/core/fleet/skill-records.js';
import { attestSkillCard } from '../src/core/fleet/skill-attestation.js';
import { armDaemonSpendGuard, clearDaemonSpendGuard } from '../src/core/daemon/state.js';
import { writeDaemonActivity } from '../src/core/daemon/activity.js';
import * as activationPermit from '../src/core/daemon/activation-permit.js';
import { loadQueuedAutonomyItemsDetailed } from '../src/core/portfolio/queued-autonomy.js';
import type { Proposal } from '../src/core/types.js';
import * as inboxMerge from '../src/core/inbox/merge.js';
import type { PostMergeObservationReadResult } from '../src/core/fleet/post-merge-observations.js';
import { postMergeObservationLedgerPath } from '../src/core/fleet/post-merge-observations.js';
import type { PostMergeStabilityReadResult } from '../src/core/fleet/post-merge-stability.js';

import {
  git,
  seedAuthenticatedRealizedProposal,
  baseConfig,
  withFoundry,
  actionAuthorityProjection,
  withRoutableMid,
  withRoutableFrontierAndMid,
  settledLearningTimestamp,
  testAttemptId,
  canonicalDispatchFixture,
  recordDispatchProduction,
  makeEvidencePack,
  docsDiff,
  makeBacklogItem,
  makeTrustedDiagnosticResliceItem,
  recordDiagnosticEmpty,
  makeTrustedProposalRepairItem,
  makeTrustedCaptureRepairItem,
  seedHealthyRepairRecoveryEvents,
  makeGoalRecord,
  writeGoalRecords,
  ensurePrivateAshlrDir,
  ensurePrivateFleetDir,
  ensurePrivateSubdir,
  writeEnrollmentFixture,
  writeBacklogSnapshot,
  createSignedProposal,
  recordFrontierShipDecision,
  writeRunningDaemon,
  writeDaemonLock,
  installM49HomeHarness,
  operationalAuthorityProjection,
  withTemporaryEnv,
  withFakeNow,
} from './helpers/m49-fleet-status-fixtures.js';

describe(
  'buildFleetStatus — read-only aggregation (M49) — part 4',
  { timeout: process.platform === 'win32' ? 90_000 : 15_000 },
  () => {
  const harness = installM49HomeHarness();

  it('keeps backlog eligible when matching pending proposals are stale under production velocity', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const item = makeBacklogItem(repo, 'repo:goal:stale-pending', 'Stale pending proposal work', 7);
    const cfg = withFoundry({
      productionVelocity: { enabled: true, profile: 'resource-control', stalePendingTtlHours: 24 },
    });
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [item], '2026-07-03T00:00:00.000Z');
    await withFakeNow(new Date('2026-07-01T00:00:00.000Z'), async () => {
      createProposal(
        {
          repo,
          origin: 'agent',
          kind: 'patch',
          title: 'Old proposal for pending queue work',
          summary: 'This stale pending proposal covers the queued item.',
          diff: docsDiff('stale pending'),
          workItemId: item.id,
        },
        cfg,
      );
    });

    const s = await withFakeNow(new Date('2026-07-03T00:00:00.000Z'), () => buildFleetStatus(cfg));

    expect(s.proposals.pending).toBe(1);
    expect(s.queue.backlogItems).toBe(1);
    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.cooldownItems).toBe(0);
    expect(s.queue.pendingItems).toBe(0);
    expect(s.queue.next?.[0]).toMatchObject({ id: item.id, repo });
    expect(s.nextActions).toContainEqual(expect.objectContaining({
      id: 'build-backlog',
      detail: `Start with ${item.title}`,
      target: repo,
    }));
  });

  it('keeps unrelated backlog eligible when a workItemId proposal mentions another item', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const covered = makeBacklogItem(repo, 'repo:goal:covered', 'Covered proposal work', 7);
    const mentioned = makeBacklogItem(repo, 'repo:goal:mentioned', 'Mentioned but fresh work', 6);
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [covered, mentioned]);
    createProposal(
      {
        repo,
        origin: 'agent',
        kind: 'patch',
        title: `Proposal text mentions ${mentioned.id}`,
        summary: `Stale context mentions ${mentioned.id}, but the causal work item is different.`,
        diff: docsDiff('pending causal item'),
        workItemId: covered.id,
      },
      baseConfig(),
    );

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.backlogItems).toBe(2);
    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.pendingItems).toBe(1);
    expect(s.queue.next?.[0]).toMatchObject({ id: mentioned.id, repo });
    expect(s.nextActions).toContainEqual(expect.objectContaining({
      id: 'build-backlog',
      detail: `Start with ${mentioned.title}`,
      target: repo,
    }));
  });

  it('keeps legacy pending proposal matching for exact item-id mentions', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const item = makeBacklogItem(repo, 'repo:goal:legacy-pending', 'Legacy pending proposal work', 7);
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [item]);
    createProposal(
      {
        repo,
        origin: 'agent',
        kind: 'patch',
        title: `Legacy proposal for ${item.id}`,
        summary: 'Legacy proposal has no workItemId.',
        diff: docsDiff('legacy pending'),
      },
      baseConfig(),
    );

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.eligibleBacklogItems).toBe(0);
    expect(s.queue.pendingItems).toBe(1);
    expect(s.queue.next).toBeUndefined();
  });

  it('builds queue.next and build-backlog from eligible items instead of higher-scored cooling items', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const cooled = makeBacklogItem(repo, 'repo:goal:cooled', 'High score but cooling', 10);
    const fresh = makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 2);
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [cooled, fresh]);
    recordOutcome(cooled.id, 'empty', new Date().toISOString());

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.backlogItems).toBe(2);
    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.cooldownItems).toBe(1);
    expect(s.queue.next?.[0]).toMatchObject({
      id: fresh.id,
      title: fresh.title,
      repo,
    });
    expect(s.nextActions).toContainEqual(expect.objectContaining({
      id: 'build-backlog',
      detail: `Start with ${fresh.title}`,
      target: repo,
    }));
  });

  it('summarizes proposal starvation without letting daemon ticks steer next actions', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(repo, { recursive: true });
    const recentTick: DaemonTick = {
      ts: new Date().toISOString(),
      itemsConsidered: 2,
      proposalsCreated: 0,
      spentUsd: 0.02,
      reason: 'ok',
      proposalProduction: {
        selected: 2,
        claimed: 2,
        dispatched: 2,
        skipped: 0,
        errors: 0,
        proposalsCreated: 0,
        noProposalDispatches: 2,
        reasons: [{ reason: 'gate-blocked: completeness gate blocked proposal: typecheck failed', count: 2 }],
      },
      dispatches: [
        {
          itemId: 'repo:self-heal:one',
          title: 'Fix broken test in repo',
          repo,
          source: 'self',
          backend: 'builtin',
          tier: 'local',
          assignedBy: 'router',
          reason: 'agent returned no diff',
          dispatched: true,
          spentUsd: 0.01,
          production: {
            outcome: 'gate-blocked',
            reason: 'completeness gate blocked proposal: typecheck failed',
          },
        },
        {
          itemId: 'repo:self-heal:two',
          title: 'Add missing verify command',
          repo,
          source: 'todo',
          backend: 'builtin',
          tier: 'local',
          assignedBy: 'router',
          reason: 'agent returned no diff',
          dispatched: true,
          spentUsd: 0.01,
          production: {
            outcome: 'gate-blocked',
            reason: 'completeness gate blocked proposal: typecheck failed',
          },
        },
      ],
    };
    const staleTick: DaemonTick = {
      ts: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      itemsConsidered: 99,
      proposalsCreated: 99,
      spentUsd: 0,
      reason: 'stale',
      proposalProduction: {
        selected: 99,
        claimed: 99,
        dispatched: 99,
        skipped: 0,
        errors: 99,
        proposalsCreated: 99,
        noProposalDispatches: 99,
        reasons: [{ reason: 'stale should be ignored', count: 99 }],
      },
    };
    writeRunningDaemon(harness.getTmpHome(), [staleTick, recentTick]);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        repos: [repo],
        items: [{
          id: 'repo:self-heal:one',
          repo,
          source: 'self',
          title: 'Fix broken test in repo',
          detail: 'detail',
          value: 5,
          effort: 1,
          score: 5,
          tags: ['self-heal'],
          ts: '2026-07-03T00:00:00.000Z',
        }],
      }),
      'utf8',
    );

    const s = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
    }));

    expect(s.autonomyEffectiveness).toMatchObject({
      phase: 'proposal-starved',
      canAutoMergeNow: false,
      bottleneck: 'proposal-production',
      counts: {
        backlogItems: 1,
        pendingProposals: 0,
      },
    });
    expect(s.autonomyEffectiveness?.summary).toContain('no pending proposals');
    expect(s.proposalProduction).toMatchObject({
      selected: 2,
      claimed: 2,
      dispatched: 2,
      skipped: 0,
      errors: 0,
      proposalsCreated: 0,
      noProposalDispatches: 2,
      topReasons: [{ reason: 'gate-blocked: completeness gate blocked proposal: typecheck failed', count: 2 }],
    });
    expect(s.proposalProduction?.recentNoProposalDispatches).toHaveLength(2);
    expect(s.proposalProduction?.recentNoProposalDispatches[0]).toMatchObject({
      productionOutcome: 'gate-blocked',
      reason: 'completeness gate blocked proposal: typecheck failed',
    });
    expect(s.autonomyEffectiveness?.summary).toContain('2 recent dispatch(es) produced no proposal');
    expect(s.autonomyEffectiveness?.summary).toContain('top reason: gate-blocked: completeness gate blocked proposal: typecheck failed');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-proposal-production');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-dispatch-skips');
    expect(s.missionBrief?.action?.id).not.toBe('inspect-proposal-production');
  });

  it('keeps proposal-disabled attempts out of operator production diagnosis', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const recentTick: DaemonTick = {
      ts: new Date().toISOString(),
      itemsConsidered: 4,
      proposalsCreated: 0,
      spentUsd: 0,
      reason: 'ok',
      proposalProduction: {
        selected: 4,
        claimed: 4,
        dispatched: 4,
        skipped: 0,
        errors: 0,
        proposalsCreated: 0,
        noProposalDispatches: 4,
        reasons: [
          { reason: 'proposal-disabled: proposal filing disabled for this sandboxed attempt', count: 2 },
          { reason: 'proposal-disabled: proposal filing disabled for this api-model attempt', count: 1 },
          { reason: 'empty-diff: agent returned no diff', count: 1 },
        ],
      },
      dispatches: [
        {
          itemId: 'repo:goal:suppressed-one',
          title: 'Suppressed one',
          repo,
          source: 'goal',
          backend: 'codex',
          tier: 'frontier',
          assignedBy: 'router',
          reason: 'proposal-disabled: proposal filing disabled for this sandboxed attempt',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'proposal-disabled',
            reason: 'proposal filing disabled for this sandboxed attempt',
          },
        },
        {
          itemId: 'repo:goal:suppressed-two',
          title: 'Suppressed two',
          repo,
          source: 'goal',
          backend: 'codex',
          tier: 'frontier',
          assignedBy: 'router',
          reason: 'proposal-disabled: proposal filing disabled for this sandboxed attempt',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'proposal-disabled',
            reason: 'proposal filing disabled for this sandboxed attempt',
          },
        },
        {
          itemId: 'repo:goal:suppressed-api',
          title: 'Suppressed api model',
          repo,
          source: 'goal',
          backend: 'local-coder',
          tier: 'mid',
          assignedBy: 'router',
          reason: 'proposal-disabled: proposal filing disabled for this api-model attempt',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'proposal-disabled',
            reason: 'proposal filing disabled for this api-model attempt',
          },
        },
        {
          itemId: 'repo:goal:empty',
          title: 'Empty diff',
          repo,
          source: 'goal',
          backend: 'claude',
          tier: 'frontier',
          assignedBy: 'router',
          reason: 'agent returned no diff',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'empty-diff',
            reason: 'agent returned no diff',
          },
        },
      ],
    };
    writeRunningDaemon(harness.getTmpHome(), [recentTick]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5),
    ], new Date().toISOString());

    const s = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
    }));

    expect(s.proposalProduction).toMatchObject({
      noProposalDispatches: 4,
      suppressedDispatches: 3,
      diagnosticNoProposalDispatches: 1,
      diagnosticTopReasons: [{ reason: 'empty-diff: agent returned no diff', count: 1 }],
    });
    expect(s.proposalProduction?.topReasons[0]?.reason).toContain('proposal-disabled');
    expect(s.proposalProduction?.topReasons.map((reason) => reason.reason)).toContain(
      'proposal-disabled: proposal filing disabled for this api-model attempt',
    );
    expect(s.proposalProduction?.recentNoProposalDispatches).toHaveLength(4);
    expect(s.proposalProduction?.recentDiagnosticNoProposalDispatches).toHaveLength(1);
    expect(s.proposalProduction?.recentDiagnosticNoProposalDispatches[0]).toMatchObject({
      itemId: 'repo:goal:empty',
      reason: 'agent returned no diff',
    });
    expect(s.autonomyEffectiveness?.summary).toContain('1 recent dispatch(es) produced no proposal');
    expect(s.autonomyEffectiveness?.summary).toContain('top reason: empty-diff: agent returned no diff');
    expect(s.autonomyEffectiveness?.summary).not.toContain('proposal-disabled');
    expect(s.contextEfficiency?.signals.suppressedNoProposalDispatches).toBe(3);
    expect(s.contextEfficiency?.risks.map((risk) => risk.id)).not.toContain('proposal-yield-low');
    expect(s.contextEfficiency?.recommendations.join('\n')).not.toContain('Reslice low-yield backlog items');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-proposal-production');
    const dispatchYieldAction = s.nextActions?.find((action) => action.id === 'inspect-dispatch-yield');
    expect(dispatchYieldAction?.detail ?? '').not.toContain('proposal-disabled');
  });

  it('keeps all-suppressed proposal-production windows out of operator reason text', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const recentTick: DaemonTick = {
      ts: new Date().toISOString(),
      itemsConsidered: 2,
      proposalsCreated: 0,
      spentUsd: 0,
      reason: 'ok',
      proposalProduction: {
        selected: 2,
        claimed: 2,
        dispatched: 2,
        skipped: 0,
        errors: 0,
        proposalsCreated: 0,
        noProposalDispatches: 2,
        reasons: [
          { reason: 'proposal-disabled: proposal filing disabled for this sandboxed attempt', count: 1 },
          { reason: 'proposal-disabled: proposal filing disabled for this api-model attempt', count: 1 },
        ],
      },
      dispatches: [
        {
          itemId: 'repo:goal:suppressed-sandbox',
          title: 'Suppressed sandbox',
          repo,
          source: 'goal',
          backend: 'codex',
          tier: 'frontier',
          assignedBy: 'router',
          reason: 'proposal-disabled: proposal filing disabled for this sandboxed attempt',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'proposal-disabled',
            reason: 'proposal filing disabled for this sandboxed attempt',
          },
        },
        {
          itemId: 'repo:goal:suppressed-api',
          title: 'Suppressed api model',
          repo,
          source: 'goal',
          backend: 'local-coder',
          tier: 'mid',
          assignedBy: 'router',
          reason: 'proposal-disabled: proposal filing disabled for this api-model attempt',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'proposal-disabled',
            reason: 'proposal filing disabled for this api-model attempt',
          },
        },
      ],
    };
    writeRunningDaemon(harness.getTmpHome(), [recentTick]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5),
    ], new Date().toISOString());

    const s = await buildFleetStatus(baseConfig());

    expect(s.proposalProduction).toMatchObject({
      noProposalDispatches: 2,
      suppressedDispatches: 2,
      diagnosticNoProposalDispatches: 0,
      diagnosticTopReasons: [],
      recentDiagnosticNoProposalDispatches: [],
    });
    expect(s.proposalProduction?.topReasons.map((reason) => reason.reason)).toEqual([
      'proposal-disabled: proposal filing disabled for this api-model attempt',
      'proposal-disabled: proposal filing disabled for this sandboxed attempt',
    ]);
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('no-proposal 0, suppressed 2');
    expect(formatted).not.toContain('proposal-disabled');
    expect(formatted).not.toContain('proposal filing disabled');
    expect(s.autonomyEffectiveness?.summary).not.toContain('proposal-disabled');
    expect(s.autonomyEffectiveness?.summary).not.toContain('proposal filing disabled');
    expect(JSON.stringify(s.nextActions ?? [])).not.toContain('proposal filing disabled');
    expect(s.missionBrief?.whyNow ?? '').not.toContain('proposal filing disabled');
  });

  it('uses aggregate production reasons for diagnostics when dispatch samples are absent', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const recentTick: DaemonTick = {
      ts: new Date().toISOString(),
      itemsConsidered: 10,
      proposalsCreated: 0,
      spentUsd: 0,
      reason: 'ok',
      proposalProduction: {
        selected: 10,
        claimed: 10,
        dispatched: 10,
        skipped: 0,
        errors: 0,
        proposalsCreated: 0,
        noProposalDispatches: 10,
        reasons: [
          { reason: 'proposal-disabled: proposal filing disabled for this sandboxed attempt', count: 7 },
          { reason: 'empty-diff: engine "local-coder" completed without file changes', count: 3 },
        ],
      },
      dispatches: [],
    };
    writeRunningDaemon(harness.getTmpHome(), [recentTick]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5),
    ], new Date().toISOString());

    const s = await buildFleetStatus(baseConfig());

    expect(s.proposalProduction).toMatchObject({
      noProposalDispatches: 10,
      suppressedDispatches: 7,
      diagnosticNoProposalDispatches: 3,
      diagnosticTopReasons: [
        { reason: 'empty-diff: engine "local-coder" completed without file changes', count: 3 },
      ],
    });
    expect(s.proposalProduction?.topReasons[0]?.reason).toContain('proposal-disabled');
    expect(s.autonomyEffectiveness?.summary).toContain('3 recent dispatch(es) produced no proposal');
    expect(s.autonomyEffectiveness?.summary).toContain('empty-diff: engine "local-coder" completed without file changes');
    expect(s.autonomyEffectiveness?.summary).not.toContain('proposal-disabled');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-proposal-production');
  });

  it('keeps skipped not-attempted rows out of no-proposal diagnostics', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const recentTick: DaemonTick = {
      ts: new Date().toISOString(),
      itemsConsidered: 9,
      proposalsCreated: 0,
      spentUsd: 0,
      reason: 'ok',
      proposalProduction: {
        selected: 9,
        claimed: 9,
        dispatched: 3,
        skipped: 6,
        errors: 0,
        proposalsCreated: 0,
        noProposalDispatches: 3,
        reasons: [
          { reason: 'not-attempted', count: 6 },
          { reason: 'empty-diff: engine "local-coder" completed without file changes', count: 3 },
        ],
      },
      dispatches: [
        ...Array.from({ length: 6 }, (_, idx) => ({
          itemId: `repo:goal:skip-${idx}`,
          title: `Skipped ${idx}`,
          repo,
          source: 'goal' as const,
          backend: null,
          tier: null,
          assignedBy: 'daemon',
          reason: 'not-attempted',
          dispatched: false,
          spentUsd: 0,
          skipReason: 'not-attempted',
        })),
        ...Array.from({ length: 3 }, (_, idx) => ({
          itemId: `repo:goal:empty-${idx}`,
          title: `Empty ${idx}`,
          repo,
          source: 'goal' as const,
          backend: 'local-coder' as const,
          tier: 'local' as const,
          assignedBy: 'router',
          reason: 'engine "local-coder" completed without file changes',
          dispatched: true,
          spentUsd: 0,
          production: {
            outcome: 'empty-diff' as const,
            reason: 'engine "local-coder" completed without file changes',
          },
        })),
      ],
    };
    writeRunningDaemon(harness.getTmpHome(), [recentTick]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5),
    ], new Date().toISOString());

    const s = await buildFleetStatus(baseConfig());

    expect(s.proposalProduction?.topReasons[0]).toEqual({ reason: 'not-attempted', count: 6 });
    expect(s.proposalProduction?.skipReasons[0]).toEqual({ reason: 'not-attempted', count: 6 });
    expect(s.proposalProduction?.diagnosticTopReasons[0]).toEqual({
      reason: 'empty-diff: engine "local-coder" completed without file changes',
      count: 3,
    });
    expect(s.proposalProduction?.diagnosticTopReasons.map((reason) => reason.reason)).not.toContain('not-attempted');
    expect(s.autonomyEffectiveness?.summary).toContain('3 recent dispatch(es) produced no proposal');
    expect(s.autonomyEffectiveness?.summary).toContain('empty-diff: engine "local-coder" completed without file changes');

    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-dispatch-skips');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-proposal-production');
  });

  it('reports durable dispatch-production yield from the append-only ledger', async () => {
    const now = settledLearningTimestamp();
    const attemptA = 'attempt-00000000-0000-4000-8000-00000000000a';
    const attemptB = 'attempt-00000000-0000-4000-8000-00000000000b';
    const attemptC = 'attempt-00000000-0000-4000-8000-00000000000c';
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-a',
      source: 'todo',
      repo: '/repo/a',
      title: 'PROMPT_CANARY_M49',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'ENV_CANARY_M49',
      routeReason: 'STDOUT_CANARY_M49',
      routeSnapshot: {
        backend: 'local-coder',
        tier: 'mid',
        reason: 'FILE_CONTENT_CANARY_M49',
      },
      outcome: 'empty-diff',
      proposalCreated: false,
      attemptId: attemptA,
      runId: 'run-item-a',
      trajectoryId: `run:${attemptA}`,
      spentUsd: 0.001,
      reason: 'DIFF_CANARY_M49',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      {
        ...baseEvent,
        itemId: 'item-b',
        attemptId: attemptB,
        runId: 'run-item-b',
        trajectoryId: `run:${attemptB}`,
        outcome: 'gate-blocked',
        reason: 'completeness gate blocked proposal',
      },
      {
        ...baseEvent,
        itemId: 'repo:proposal-repair-capture:abcdef123456',
        title: 'Repair dispatch capture failure for repo item repo:self-heal:stalled',
        source: 'goal',
        backend: 'codex',
        tier: 'frontier',
        model: 'gpt-5.5',
        routeSnapshot: {
          backend: 'codex',
          tier: 'frontier',
          model: 'gpt-5.5',
          assignedBy: 'ENV_CANARY_M49',
          reason: 'FILE_CONTENT_CANARY_M49',
        },
        outcome: 'proposal-created',
        proposalCreated: true,
        proposalId: 'prop-c',
        attemptId: attemptC,
        runId: 'run-item-c',
        trajectoryId: `run:${attemptC}`,
        reason: 'proposal filed',
      },
    ]);

    const s = await buildFleetStatus(withRoutableMid());

    expect(s.dispatchProductionSource).toMatchObject({
      sourceState: 'healthy',
      sourcePresent: true,
      complete: true,
      filesRead: 1,
      invalidRows: 0,
    });
    expect(s.learningMetrics).toMatchObject({
      state: 'available',
      denominator: 'dispatch-production',
      sourceQuality: { sourceState: 'healthy', complete: true },
    });
    expect(s.dispatchProduction).toMatchObject({
      events: 3,
      attempts: 3,
      proposalsCreated: 1,
      noProposal: 2,
      proposalRate: 1 / 3,
      outcomes: {
        proposalCreated: 1,
        emptyDiff: 1,
        gateBlocked: 1,
      },
      generatedRepairAttempts: {
        attempts: 1,
        proposalsCreated: 1,
        noProposal: 0,
        proposalRate: 1,
        captureRepairs: 1,
        diagnosticReslices: 0,
        proposalRepairs: 0,
      },
    });
    expect(s.proposalFunnel).toMatchObject({
      state: 'observational',
      source: { sourceState: 'healthy', complete: true },
      sample: { requestedWindowHours: 24, observedEvents: 3, includedAttempts: 3 },
      metrics: {
        attempts: 3,
        reportedProposalCreatedOutcomes: { count: 1, rate: 1 / 3 },
        observedProposalReferences: { count: 1, rate: 1 / 3 },
        gateBlocked: { count: 1, rate: 1 / 3 },
        emptyAttempts: { count: 1, rate: 1 / 3 },
      },
      primaryBlocker: 'gate-blocking',
      diagnosticHint: 'inspect-verification-gates',
    });
    expect(s.attemptCoverage?.production.generatedRepairAttempts).toMatchObject({
      attempts: 1,
      proposalsCreated: 1,
      captureRepairs: 1,
    });
    expect(s.dispatchProduction?.byBackend[0]).toMatchObject({
      backend: 'local-coder',
      attempts: 2,
      proposalsCreated: 0,
      proposalRate: 0,
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'healthy',
      action: 'keep-routing',
      sameTierOnly: true,
      minAttempts: 3,
      lowYieldRate: 0.2,
      diagnosticAttempts: 3,
      proposalsCreated: 1,
      generatedRepairAttempts: {
        attempts: 1,
        proposalsCreated: 1,
        noProposal: 0,
        proposalRate: 1,
        captureRepairs: 1,
        diagnosticReslices: 0,
        proposalRepairs: 0,
      },
      primaryCandidate: {
        scope: 'fleet',
        key: 'fleet',
        diagnosticAttempts: 3,
        proposalsCreated: 1,
      },
    });

    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('Dispatch yield:');
    expect(formatted).toContain('source:    healthy; files 1');
    expect(formatted).toContain('reported proposal-created 1/3');
    expect(formatted).toContain('shape:     no-diff 1, gate/capture 1, repairs 1, policy-off 0');
    expect(formatted).toContain('repair yield: capture 1 attempt; 1/1 converted (100%)');
    expect(formatted).toContain('diagnosis: healthy · fleet 1/3 33% · keep routing');
    expect(formatted).toContain('local-coder 0/2 0%');
    expect(formatted).toContain('codex 1/1 100%');
    expect(formatted).toContain('Proposal funnel:');
    expect(formatted).toContain(
      'reported proposal-created 1/3 (33%), proposal references 1/3 (33%)',
    );
    expect(formatted).toContain('diagnosis: gate-blocking');
    expect(formatted).toContain(
      'diagnostic hint (non-authoritative): inspect-verification-gates',
    );
    for (const canary of [
      'PROMPT_CANARY_M49',
      'ENV_CANARY_M49',
      'STDOUT_CANARY_M49',
      'DIFF_CANARY_M49',
      'FILE_CONTENT_CANARY_M49',
    ]) expect(formatted).not.toContain(canary);
  });

  it('withholds joined learning metrics when a settled source changes during snapshot construction', async () => {
    const now = settledLearningTimestamp();
    const cfg = baseConfig();
    const proposal = createSignedProposal(cfg, {
      title: 'Snapshot race fixture',
      diff: docsDiff('snapshot race'),
    });
    proposal.createdAt = now;
    proposal.routeSnapshot = {
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      reason: 'stable local route',
      routerPolicyVersion: ROUTER_POLICY_VERSION,
    };
    writeFileSync(
      join(harness.getTmpHome(), '.ashlr', 'inbox', `${proposal.id}.json`),
      JSON.stringify(proposal),
      'utf8',
    );
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'snapshot-race-attempt',
      source: 'goal',
      repo: '/repo/a',
      title: 'Snapshot race fixture',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'proposal-created',
      proposalCreated: true,
      proposalId: proposal.id,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });

    const inboxStore = await import('../src/core/inbox/store.js');
    const first = inboxStore.listProposalsDetailed();
    const changed = {
      ...first,
      proposals: first.proposals.map((row) => row.id === proposal.id
        ? {
            ...row,
            routeSnapshot: row.routeSnapshot
              ? { ...row.routeSnapshot, reason: 'mutated private route reason' }
              : row.routeSnapshot,
          }
        : row),
    };
    const readSpy = vi.spyOn(inboxStore, 'listProposalsDetailed')
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(changed);
    try {
      const status = await buildFleetStatus(cfg);
      expect(status.learningMetrics).toMatchObject({
        state: 'withheld',
        reason: 'learning-snapshot-unstable',
        attemptCoverage: { state: 'withheld' },
        trajectoryLearning: { state: 'withheld' },
      });
      expect(status.attemptCoverage).toBeUndefined();
      expect(status.trajectoryLearning).toBeUndefined();
      expect(JSON.stringify(status.learningMetrics)).not.toContain('proposalRate');
      expect(formatFleetStatus(status)).toContain(
        'withheld (cross-source learning snapshot changed during read)',
      );
    } finally {
      readSpy.mockRestore();
    }
  });

  it('withholds dispatch summary and funnel when a recent append changes only the raw second snapshot', async () => {
    const now = settledLearningTimestamp();
    const firstAttempt = 'attempt-00000000-0000-4000-8000-000000000011';
    const appendedAttempt = 'attempt-00000000-0000-4000-8000-000000000012';
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      itemId: 'settled-dispatch',
      source: 'goal',
      repo: '/repo/a',
      title: 'Settled dispatch',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'empty-diff',
      proposalCreated: false,
      attemptId: firstAttempt,
      runId: 'run-settled',
      trajectoryId: `run:${firstAttempt}`,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });
    const inboxStore = await import('../src/core/inbox/store.js');
    const proposalSnapshot = inboxStore.listProposalsDetailed();
    let appended = false;
    const readSpy = vi.spyOn(inboxStore, 'listProposalsDetailed')
      .mockReturnValueOnce(proposalSnapshot)
      .mockImplementation(() => {
        if (!appended) {
          appended = true;
          recordDispatchProduction({
            schemaVersion: 1,
            ts: new Date().toISOString(),
            itemId: 'recent-second-read-append',
            source: 'goal',
            repo: '/repo/a',
            title: 'Recent second read append',
            backend: 'local-coder',
            tier: 'mid',
            assignedBy: 'daemon',
            routeReason: 'local route',
            outcome: 'proposal-created',
            proposalCreated: true,
            proposalId: 'proposal-recent',
            attemptId: appendedAttempt,
            runId: 'run-recent',
            trajectoryId: `run:${appendedAttempt}`,
            spentUsd: 0,
            basis: 'run-proposal-outcome',
          });
        }
        return proposalSnapshot;
      });
    try {
      const status = await buildFleetStatus(baseConfig());
      expect(appended).toBe(true);
      expect(status.dispatchProduction).toBeUndefined();
      expect(status.dispatchYieldDiagnostics).toBeUndefined();
      expect(status.dispatchProductionSource).toMatchObject({
        sourceState: 'degraded',
        complete: false,
        rowsScanned: 2,
      });
      expect(status.proposalFunnel).toMatchObject({
        state: 'withheld',
        withheldReason: 'snapshot-unstable',
        source: { sourceState: 'degraded', complete: false },
        sample: { observedEvents: 1, includedAttempts: 1 },
      });
      expect(status.proposalFunnel?.metrics).toBeUndefined();
      expect(status.learningMetrics).toMatchObject({
        state: 'withheld',
        reason: 'learning-snapshot-unstable',
        sourceQuality: { sourceState: 'degraded', complete: false, rowsScanned: 2 },
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('propagates a degraded second dispatch read into every invalidated projection', async () => {
    const now = settledLearningTimestamp();
    const attemptId = 'attempt-00000000-0000-4000-8000-000000000021';
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      itemId: 'degraded-second-read',
      source: 'goal',
      repo: '/repo/a',
      title: 'Degraded second read',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'empty-diff',
      proposalCreated: false,
      attemptId,
      runId: 'run-degraded-second-read',
      trajectoryId: `run:${attemptId}`,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });
    const inboxStore = await import('../src/core/inbox/store.js');
    const proposalSnapshot = inboxStore.listProposalsDetailed();
    let degraded = false;
    const readSpy = vi.spyOn(inboxStore, 'listProposalsDetailed')
      .mockReturnValueOnce(proposalSnapshot)
      .mockImplementation(() => {
        if (!degraded) {
          degraded = true;
          const path = join(
            process.env.ASHLR_HOME!,
            'dispatch-production',
            `${now.slice(0, 10)}.jsonl`,
          );
          writeFileSync(path, `${readFileSync(path, 'utf8')}not-json\n`, 'utf8');
        }
        return proposalSnapshot;
      });
    try {
      const status = await buildFleetStatus(baseConfig());
      expect(degraded).toBe(true);
      expect(status.dispatchProduction).toBeUndefined();
      expect(status.dispatchProductionSource).toMatchObject({
        sourceState: 'degraded',
        complete: false,
        invalidRows: 1,
      });
      expect(status.proposalFunnel).toMatchObject({
        state: 'withheld',
        withheldReason: 'snapshot-unstable',
        source: { sourceState: 'degraded', complete: false },
      });
      expect(status.proposalFunnel?.metrics).toBeUndefined();
      expect(status.learningMetrics).toMatchObject({
        state: 'withheld',
        reason: 'learning-snapshot-unstable',
        sourceQuality: { sourceState: 'degraded', complete: false, invalidRows: 1 },
        dispatchProduction: { state: 'withheld' },
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('withholds all-recent learning activity until the shared cutoff settles', async () => {
    const now = new Date().toISOString();
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'still-settling',
      source: 'goal',
      repo: '/repo/a',
      title: 'Still settling',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });

    const status = await buildFleetStatus(baseConfig());
    expect(status.learningMetrics).toMatchObject({
      state: 'withheld',
      reason: 'learning-snapshot-settling',
      excludedRows: 1,
      settledThrough: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      attemptCoverage: { state: 'withheld' },
      trajectoryLearning: { state: 'withheld' },
    });
    expect(status.attemptCoverage).toBeUndefined();
    expect(status.trajectoryLearning).toBeUndefined();
    const formatted = formatFleetStatus(status);
    expect(formatted).toContain('1 newer row(s) excluded');
    expect(formatted).toContain('withheld (dispatch rows are still inside the settlement window)');
    expect(formatted).not.toContain('attempts:  0 in 24h');
  });

  it('withholds every public yield projection for the live six-row/four-invalid source shape', async () => {
    const now = new Date().toISOString();
    const valid = {
      schemaVersion: 1,
      ts: now,
      itemId: 'valid-partial-source',
      source: 'goal',
      repo: '/repo/a',
      title: 'Valid partial source row',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local-mid bulk',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0.001,
      basis: 'run-proposal-outcome',
    } satisfies DispatchProductionEvent;
    recordDispatchProduction([
      valid,
      { ...valid, itemId: 'valid-partial-source-b', title: 'Second valid partial source row' },
    ]);
    const dir = join(process.env.ASHLR_HOME!, 'dispatch-production');
    const path = join(dir, `${now.slice(0, 10)}.jsonl`);
    writeFileSync(path, `${readFileSync(path, 'utf8')}not-json\n{}\n[]\n{"schemaVersion":1}\n`, 'utf8');

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchProduction).toBeUndefined();
    expect(s.dispatchProductionSource).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      rowsScanned: 6,
      invalidRows: 4,
    });
    expect(s.learningMetrics).toMatchObject({
      state: 'withheld',
      denominator: 'dispatch-production',
      reason: 'dispatch-source-degraded',
      sourceQuality: { sourceState: 'degraded', complete: false, rowsScanned: 6, invalidRows: 4 },
      dispatchProduction: {
        state: 'withheld',
        reasons: ['dispatch-production-source-degraded'],
        withheldMetrics: ['dispatchProduction'],
      },
    });
    expect(s.attemptCoverage).toBeUndefined();
    expect(s.trajectoryLearning).toBeUndefined();
    expect(s.dispatchYieldDiagnostics).toBeUndefined();
    expect(s.proposalFunnel).toMatchObject({
      state: 'withheld',
      withheldReason: 'source-degraded',
      source: { sourceState: 'degraded', complete: false },
      sample: { observedEvents: 2, includedAttempts: 2 },
      primaryBlocker: 'source-unavailable',
      diagnosticHint: 'repair-telemetry-source',
    });
    expect(s.proposalFunnel?.metrics).toBeUndefined();
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('source:    degraded (partial)');
    expect(formatted).toContain('withheld because the bounded dispatch source is incomplete');
    expect(formatted).toContain('Proposal funnel:');
    expect(formatted).toContain('output:    withheld (source-degraded)');
    expect(formatted).toContain('withheld (dispatch denominator degraded; 4 invalid row(s))');
    expect(formatted).not.toContain('proposals 0/2');
    expect(JSON.stringify(s)).not.toContain('"diagnosticProposalRate":0');
    expect(JSON.stringify(s)).not.toContain('"proposalRate":0');
    expect(formatted).not.toContain('attempts:  0 in 24h');
    expect(formatted).not.toContain('trajectories: 0 observed in 24h');
    const staleSummary: NonNullable<FleetStatus['dispatchProduction']> = {
      windowHours: 24,
      events: 2,
      attempts: 2,
      noProposal: 2,
      proposalRate: 0,
      diagnosticAttempts: 2,
      diagnosticNoProposal: 2,
      diagnosticProposalRate: 0,
      proposalsCreated: 0,
      spentUsd: 0,
      outcomes: {
        proposalCreated: 0, emptyDiff: 2, gateBlocked: 0, engineFailed: 0,
        sandboxFailed: 0, proposalCaptureError: 0, proposalDisabled: 0,
      },
      topReasons: [], diagnosticTopReasons: [], byBackend: [], bySource: [],
      byRepo: [], byBackendModel: [], byBackendSource: [],
    };
    const staleFormatted = formatFleetStatus({
      ...s,
      dispatchProduction: staleSummary,
    });
    expect(staleFormatted).not.toContain('proposals 0/2');
    expect(staleFormatted).toContain('withheld because the bounded dispatch source is incomplete');
    const missingFormatted = formatFleetStatus({
      ...s,
      dispatchProduction: staleSummary,
      dispatchProductionSource: undefined,
    });
    expect(missingFormatted).not.toContain('proposals 0/2');
    expect(missingFormatted).toContain('Dispatch yield:\n  unavailable');
  });

  it('withholds degraded and missing join metrics instead of publishing false zeros', async () => {
    const now = settledLearningTimestamp();
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'join-source-attempt',
      source: 'goal',
      repo: '/repo/a',
      title: 'Join source attempt',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });
    recordAgentAction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'empty-diff',
      action: 'daemon:dispatch',
      summary: 'local empty-diff for join source attempt',
      repo: '/repo/a',
      itemId: 'join-source-attempt',
      source: 'goal',
      backend: 'local-coder',
      tier: 'mid',
    });
    const actionPath = join(agentActionsDir(), `${now.slice(0, 10)}.jsonl`);
    writeFileSync(actionPath, `${readFileSync(actionPath, 'utf8')}not-json\n`, 'utf8');

    const s = await buildFleetStatus(baseConfig());

    expect(s.learningMetrics).toMatchObject({
      state: 'available',
      attemptCoverage: {
        state: 'partial',
        reasons: expect.arrayContaining([
          'agent-actions-source-degraded',
          'outcomes-source-missing',
          'decisions-source-missing',
          'evidence-source-missing',
          'worked-source-missing',
        ]),
        withheldMetrics: expect.arrayContaining([
          'coverage.agentAction',
          'coverage.outcomeRecord',
          'coverage.decision',
          'coverage.evidence',
          'coverage.worked',
        ]),
      },
      trajectoryLearning: {
        state: 'partial',
        reasons: expect.arrayContaining([
          'agent-actions-source-degraded',
          'outcomes-source-missing',
          'post-merge-source-missing',
          'skill-use-source-missing',
        ]),
      },
    });
    expect(s.attemptCoverage?.production).toMatchObject({ attempts: 1, diagnosticAttempts: 1 });
    expect(s.attemptCoverage?.coverage).toEqual({});
    expect(s.attemptCoverage?.recent[0]?.coverage).toEqual({});
    expect(s.trajectoryLearning?.population).toEqual({
      observed: 1, learningEligible: 0, incomplete: 0, degraded: 1,
    });
    expect(s.trajectoryLearning?.trajectories).toBe(1);
    expect(s.trajectoryLearning?.coverage).toEqual({ dispatch: { count: 0, rate: 0 } });
    expect(s.trajectoryLearning?.terminalOutcomes).toBeUndefined();
    expect(s.trajectoryLearning?.realizedOutcomes).toBeUndefined();
    expect(s.trajectoryLearning?.routeSpine).toEqual({});
    expect(s.trajectoryLearning?.recent).toBeUndefined();
    expect(s.trajectoryLearning?.traces).toEqual({ state: 'degraded', records: [] });
    expect(s.trajectoryLearning?.skillObservation).toEqual({
      eventState: 'none', sampleState: 'unavailable',
    });

    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('trajectories: 1 observed in 24h');
    expect(formatted).toContain('eligibility:  0 learning-eligible, 0 incomplete, 1 degraded');
    expect(formatted).toContain('actions withheld, worked withheld, decisions withheld, evidence withheld');
    expect(formatted).toContain('outcomes:     withheld (outcome denominator unavailable)');
    expect(formatted).not.toContain('actions 0 (0%)');
    expect(formatted).not.toContain('dispatch->decision 0 (0%)');
  });

  it('requires a healthy action source only for authoritative no-proposal outcomes', async () => {
    const now = settledLearningTimestamp();
    const repo = join(harness.getTmpHome(), 'repo-action-authority');
    const cfg = baseConfig();
    const proposalItemId = 'repo-action-authority:goal:proposal';
    const proposal = createSignedProposal(cfg, {
      title: 'Action-independent proposal trajectory',
      diff: docsDiff('action-independent proposal trajectory'),
    });
    proposal.createdAt = now;
    proposal.repo = repo;
    proposal.workItemId = proposalItemId;
    proposal.workSource = 'goal';
    proposal.runId = 'run-action-independent-proposal';
    proposal.trajectoryId = 'trajectory-action-independent-proposal';
    writeFileSync(
      join(harness.getTmpHome(), '.ashlr', 'inbox', `${proposal.id}.json`),
      JSON.stringify(proposal),
      'utf8',
    );
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], now);
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      itemId: proposalItemId,
      source: 'goal',
      repo,
      title: proposal.title,
      backend: 'codex',
      tier: 'frontier',
      model: 'gpt-5.5',
      assignedBy: 'daemon',
      routeReason: 'proposal authority fixture',
      outcome: 'proposal-created',
      proposalCreated: true,
      proposalId: proposal.id,
      runId: proposal.runId,
      trajectoryId: proposal.trajectoryId,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });
    recordDecision({
      ts: now,
      proposalId: proposal.id,
      workItemId: proposalItemId,
      runId: proposal.runId,
      trajectoryId: proposal.trajectoryId,
      action: 'judged',
      verdict: 'ship',
    });

    const attemptId = 'attempt-00000000-0000-4000-8000-000000000049';
    const runId = 'run-action-authority-no-proposal';
    const trajectoryId = `run:${attemptId}`;
    const itemId = 'repo-action-authority:goal:no-proposal';
    const runEventSummary = {
      runId,
      status: 'done' as const,
      outcome: 'empty-diff',
      proposalCreated: false,
    };
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      itemId,
      source: 'goal',
      repo,
      title: 'No proposal action authority fixture',
      backend: 'local-coder',
      tier: 'local',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'no-proposal authority fixture',
      outcome: 'empty-diff',
      proposalCreated: false,
      attemptId,
      runId,
      trajectoryId,
      runEventSummary,
      spentUsd: 0,
      basis: 'run-proposal-outcome',
    });
    recordAgentAction({
      schemaVersion: 1,
      ts: now,
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'no-proposal',
      action: 'daemon:dispatch',
      summary: 'valid no-proposal terminal carrier',
      repo,
      itemId,
      source: 'goal',
      runId,
      trajectoryId,
      backend: 'local-coder',
      tier: 'local',
      model: 'qwen',
      runEventSummary,
    });
    const actionPath = join(agentActionsDir(), `${now.slice(0, 10)}.jsonl`);
    writeFileSync(actionPath, `${readFileSync(actionPath, 'utf8')}not-json\n`, 'utf8');

    const status = await buildFleetStatus(cfg);

    expect(status.workspace?.sourceQuality).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      invalidRows: 1,
    });
    expect(status.trajectoryLearning).toMatchObject({
      trajectories: 2,
      population: { observed: 2, learningEligible: 1, incomplete: 0, degraded: 1 },
      terminalOutcomes: { pending: 1, 'no-proposal': 0 },
    });
    expect(status.trajectoryLearning?.terminalOutcomes).toBeDefined();
    expect(status.learningMetrics?.trajectoryLearning?.withheldMetrics)
      .not.toEqual(expect.arrayContaining(['terminalOutcomes']));
  });



  it('does not promote diagnostic drain when queued reslices are cooling', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    const reslice = makeTrustedDiagnosticResliceItem(repo, '777777777777', 9);
    const fresh = makeBacklogItem(repo, 'repo:goal:fresh-generic', 'Fresh generic work', 2, 'goal');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [reslice, fresh], now);
    recordOutcome(generatedRepairCooldownKey(reslice), 'empty', now);
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-cooling-reslice-a',
      source: 'goal',
      repo,
      title: 'Improve no-alt yield',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local-coder bulk',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'engine "local-coder" completed without file changes',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'item-cooling-reslice-b' },
      { ...baseEvent, itemId: 'item-cooling-reslice-c' },
    ]);

    const s = await buildFleetStatus(baseConfig());
    const actionIds = s.nextActions?.map((action) => action.id) ?? [];

    expect(s.queue.generatedWork).toMatchObject({
      diagnosticReslices: 1,
      proposalRepair: 1,
      captureRepairs: 0,
    });
    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.cooldownItems).toBe(1);
    expect(s.queue.next?.[0]).toMatchObject({
      id: fresh.id,
      title: fresh.title,
    });
    expect(actionIds).not.toContain('drain-diagnostic-reslices');
    expect(actionIds).not.toContain('inspect-dispatch-yield');
    expect(actionIds[0]).toBe('build-backlog');
  });

  it('keeps verification failure repair ahead of diagnostic drain while merge gate is blocked', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: now,
        repos: [repo],
        items: [makeTrustedDiagnosticResliceItem(repo, '888888888888', 9)],
      }),
      'utf8',
    );
    const cfg = withRoutableMid({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    createSignedProposal(cfg, {
      title: 'Failed verify docs change',
      diff: docsDiff('failed verify with reslices'),
      verifyResult: { passed: false, failed: ['npm test'], source: 'auto-merge-preflight' },
    });
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-reslice-a',
      source: 'goal',
      repo,
      title: 'Improve no-alt yield',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local-coder bulk',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'engine "local-coder" completed without file changes',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'item-reslice-b' },
      { ...baseEvent, itemId: 'item-reslice-c' },
    ]);

    const s = await buildFleetStatus(cfg);
    const actionIds = s.nextActions?.map((action) => action.id) ?? [];

    expect(s.autoMergeReadiness).toMatchObject({
      knownVerificationFailed: 1,
      blocked: 1,
    });
    expect(actionIds[0]).toBe('repair-verification-failures');
    expect(actionIds).not.toContain('drain-diagnostic-reslices');
    const failureAction = s.nextActions?.find((action) => action.id === 'repair-verification-failures');
    expect(failureAction).toMatchObject({
      label: 'Drain failed proposals',
      commands: [
        expect.objectContaining({
          label: 'Inspect failed proposals',
          argv: ['ashlr', 'inbox', '--json'],
          safety: 'read-only',
        }),
        expect.objectContaining({
          label: 'Inspect fleet status',
          argv: ['ashlr', 'fleet', 'status', '--json'],
          safety: 'read-only',
        }),
      ],
    });
    expect(s.nextActions?.flatMap((action) => action.commands ?? []).some((command) =>
      command.argv.join(' ') === 'ashlr daemon start --once'
    )).toBe(false);
    expect(s.autonomousShipReadiness?.topBlocker).toMatchObject({
      id: 'verification-failed',
    });
    expect(s.autonomousShipReadiness?.primaryAction).toMatchObject({
      id: 'repair-verification-failures',
    });
    expect(s.missionBrief).toMatchObject({
      directive: 'Drain failed proposal blockers',
      operatingMode: 'verify-only',
      blocker: { id: 'verification-failed' },
      action: { id: 'repair-verification-failures' },
    });
  });

  it('surfaces latest diagnostic reslice drain result even after queued generated work is gone', async () => {
    const now = new Date().toISOString();
    writeRunningDaemon(harness.getTmpHome(), [
      {
        ts: now,
        itemsConsidered: 2,
        proposalsCreated: 1,
        spentUsd: 0.02,
        reason: 'ok',
        drain: {
          mode: 'diagnostic-reslices',
          available: 5,
          selected: 2,
          selectedItemIds: ['reslice-a', 'reslice-b'],
          limit: 3,
          capped: true,
          automatic: true,
        },
        proposalProduction: {
          selected: 2,
          claimed: 2,
          dispatched: 2,
          skipped: 0,
          errors: 0,
          proposalsCreated: 1,
          noProposalDispatches: 1,
          reasons: [{ reason: 'proposal-created', count: 1 }],
        },
      },
    ], now);

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.generatedWork).toBeUndefined();
    expect(s.queue.diagnosticResliceDrain).toMatchObject({
      mode: 'diagnostic-reslices',
      latestAt: now,
      available: 5,
      selected: 2,
      selectedItemIds: ['reslice-a', 'reslice-b'],
      limit: 3,
      capped: true,
      automatic: true,
      dispatched: 2,
      skipped: 0,
      errors: 0,
      proposalsCreated: 1,
      noProposalDispatches: 1,
      topReasons: [{ reason: 'proposal-created', count: 1 }],
    });
    expect(formatFleetStatus(s)).toContain('diag drain:    selected 2/3, available 5, proposals 1, no-proposal 1 (auto, capped)');
  });

  it('excludes proposal-disabled dispatch-production from weak-yield next action', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome());
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        repos: [repo],
        items: [makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5)],
      }),
      'utf8',
    );
    const now = new Date().toISOString();
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-a',
      source: 'goal',
      repo,
      title: 'Improve low-yield dispatch',
      backend: 'codex',
      tier: 'frontier',
      assignedBy: 'daemon',
      routeReason: 'frontier route',
      outcome: 'proposal-disabled',
      proposalCreated: false,
      spentUsd: 0,
      reason: 'proposal filing disabled for this sandboxed attempt',
      runEventSummary: {
        outcome: 'proposal-disabled',
        proposalCreated: false,
        actionCounts: { proposalDisabled: 1 },
      },
      basis: 'run-proposal-outcome',
    };
    const disabled = Array.from({ length: 16 }, (_, index) => ({
      ...baseEvent,
      itemId: `disabled-${index}`,
    }));
    const diagnostic = Array.from({ length: 3 }, (_, index) => ({
      ...baseEvent,
      itemId: `diagnostic-${index}`,
      backend: 'local-coder' as const,
      tier: 'mid' as const,
      routeReason: 'local route',
      outcome: 'empty-diff' as const,
      reason: 'agent returned no diff',
      spentUsd: 0.001,
      runEventSummary: {
        outcome: 'empty-diff',
        proposalCreated: false,
        actionCounts: { diffFiles: 0 },
      },
    }));
    recordDispatchProduction([...disabled, ...diagnostic]);

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchProduction?.topReasons[0]?.reason).toBe('proposal-disabled');
    expect(s.dispatchProduction?.diagnosticTopReasons?.[0]).toEqual({
      reason: 'empty-diff',
      count: 3,
    });
    expect(s.dispatchProduction?.byBackend[0]).toMatchObject({
      backend: 'local-coder',
      diagnosticAttempts: 3,
      diagnosticNoProposal: 3,
    });
    expect(s.dispatchProduction?.byBackend.find((bucket) => bucket.backend === 'codex')).toMatchObject({
      backend: 'codex',
      attempts: 16,
      outcomes: {
        proposalDisabled: 16,
      },
    });
    const action = s.nextActions?.find((candidate) => candidate.id === 'inspect-dispatch-yield');
    expect(action).toBeUndefined();
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('reasons:   3x empty-diff');
    expect(formatted).not.toContain('reasons:   16x proposal filing disabled');
  });

  it('does not create weak-yield next action when every dispatch-production sample is proposal-disabled', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome());
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        repos: [repo],
        items: [makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5)],
      }),
      'utf8',
    );
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: settledLearningTimestamp(),
      machineId: 'm49',
      itemId: 'disabled-a',
      source: 'goal',
      repo,
      title: 'Proposal filing disabled sample',
      backend: 'codex',
      tier: 'frontier',
      assignedBy: 'daemon',
      routeReason: 'frontier route',
      outcome: 'proposal-disabled',
      proposalCreated: false,
      spentUsd: 0,
      reason: 'proposal filing disabled for this sandboxed attempt',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction(Array.from({ length: 4 }, (_, index) => ({
      ...baseEvent,
      itemId: `disabled-${index}`,
    })));

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchProduction).toMatchObject({
      attempts: 4,
      proposalsCreated: 0,
      outcomes: {
        proposalDisabled: 4,
      },
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'policy-suppressed',
      action: 'keep-routing',
      sameTierOnly: true,
      diagnosticAttempts: 0,
      proposalsCreated: 0,
      policyDisabled: 4,
      primaryCandidate: {
        scope: 'fleet',
        key: 'fleet',
        diagnosticAttempts: 0,
        policyDisabled: 4,
        verdict: 'policy-suppressed',
      },
    });
    expect(s.dispatchYieldDiagnostics?.recommendation).toContain('do not treat them as backend weakness');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-dispatch-yield');
    expect(s.attemptCoverage?.production).toMatchObject({
      attempts: 4,
      proposalCreated: 0,
      policySuppressed: 4,
      diagnosticAttempts: 0,
      diagnosticNoProposal: 0,
      diagnosticProposalRate: null,
      diagnosticNoProposalRate: null,
    });
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('diagnosis: policy-suppressed · fleet 0/0 0% · keep routing');
    expect(formatted).toContain('learning:  diagnostic 0/0 (—), no-proposal 0, policy-suppressed 4, cancelled 0');
    expect(formatted).not.toContain('proposal filing disabled');
  });

  it('subtracts cancelled outcomes from dispatch-yield diagnostic attempts', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: settledLearningTimestamp(),
      machineId: 'm49',
      itemId: 'diagnostic-a',
      source: 'goal',
      repo,
      title: 'Mixed diagnostic and cancellation sample',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0,
      reason: 'agent returned no diff',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'diagnostic-b' },
      {
        ...baseEvent,
        itemId: 'cancelled-a',
        outcome: 'cancelled',
        reason: 'selection cancelled after daemon lock ownership lost',
      },
    ]);

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchProduction).toMatchObject({
      attempts: 2,
      outcomes: { cancelled: 1 },
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'insufficient-sample',
      diagnosticAttempts: 2,
      proposalsCreated: 0,
      primaryCandidate: {
        scope: 'backend-source',
        backend: 'local-coder',
        source: 'goal',
        diagnosticAttempts: 2,
        verdict: 'insufficient-sample',
      },
    });
    expect(s.attemptCoverage?.production).toMatchObject({
      attempts: 3,
      cancelled: 1,
      diagnosticAttempts: 2,
      diagnosticNoProposal: 2,
      diagnosticProposalRate: 0,
      diagnosticNoProposalRate: 1,
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-dispatch-yield');
  });

  it('keeps daemon capture-missing rows diagnostic even with raw proposal-disabled counts', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome());
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        repos: [repo],
        items: [makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5)],
      }),
      'utf8',
    );
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: settledLearningTimestamp(),
      machineId: 'm49',
      itemId: 'capture-missing-a',
      source: 'goal',
      repo,
      title: 'Capture missing sample',
      backend: 'local-coder',
      tier: 'mid',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'proposal-disabled',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'capture-missing: required proposal dispatch ended before final capture',
      runEventSummary: {
        status: 'failed',
        outcome: 'proposal-disabled',
        proposalCreated: false,
        actionCounts: {
          proposalDisabled: 1,
          proposalCaptureAttempts: 0,
        },
      },
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction(Array.from({ length: 3 }, (_, index) => ({
      ...baseEvent,
      itemId: `capture-missing-${index}`,
    })));

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchProduction).toMatchObject({
      attempts: 3,
      proposalsCreated: 0,
      diagnosticAttempts: 3,
      diagnosticNoProposal: 3,
      outcomes: {
        proposalCaptureError: 0,
        proposalDisabled: 3,
      },
      actionCounts: {
        proposalDisabled: 3,
      },
      attemptShape: {
        backendNoDiff: 0,
        captureOrGateBlocked: 3,
        policyDisabled: 0,
      },
      diagnosticTopReasons: [
        {
          reason: 'proposal-capture-missing',
          count: 3,
        },
      ],
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      action: 'tighten-context-or-reslice',
      diagnosticAttempts: 3,
      proposalsCreated: 0,
      policyDisabled: 0,
      primaryCandidate: {
        scope: 'backend-source',
        backend: 'local-coder',
        source: 'goal',
        diagnosticAttempts: 3,
        verdict: 'actionable',
      },
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-dispatch-yield');
    expect(s.attemptCoverage?.production).toMatchObject({
      attempts: 3,
      proposalCreated: 0,
      policySuppressed: 0,
      diagnosticAttempts: 3,
      diagnosticNoProposal: 3,
    });
    expect(formatFleetStatus(s)).toContain('diagnosis: actionable · local-coder/goal 0/3 0% · tighten context/reslice');
  });

  it('marks low dispatch-yield samples as insufficient before routing action', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        repos: [repo],
        items: [makeBacklogItem(repo, 'repo:goal:fresh', 'Fresh eligible work', 5)],
      }),
      'utf8',
    );
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: new Date().toISOString(),
      machineId: 'm49',
      itemId: 'sample-a',
      source: 'goal',
      repo,
      title: 'Tiny low-yield sample',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local route',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'agent returned no diff',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'sample-b' },
    ]);

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'insufficient-sample',
      action: 'collect-more-samples',
      sameTierOnly: true,
      diagnosticAttempts: 2,
      proposalsCreated: 0,
      primaryCandidate: {
        scope: 'backend-source',
        backend: 'local-coder',
        source: 'goal',
        diagnosticAttempts: 2,
        verdict: 'insufficient-sample',
      },
    });
    expect(s.dispatchYieldDiagnostics?.recommendation).toContain('Collect 1 more diagnostic attempt');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-dispatch-yield');
    expect(formatFleetStatus(s)).toContain('diagnosis: insufficient-sample · local-coder/goal 0/2 0% · collect more samples');
  });

  it('includes queued self-heal work when the persisted backlog snapshot is stale', async () => {
    const now = new Date('2026-07-16T00:30:00.000Z');
    const queuedAt = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const staleSnapshotAt = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    const queued = {
      id: 'repo:self-heal:one',
      repo,
      source: 'self',
      title: 'Fix broken test in repo: FAIL src/repo.test.ts: expected true to be false',
      detail: 'Self-heal: test is RED.\nFirst failure: FAIL src/repo.test.ts: expected true to be false.\nInvestigate and verify the suite passes.',
      value: 5,
      effort: 1,
      score: 5,
      tags: ['self-heal', 'test'],
      ts: queuedAt,
    };
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: staleSnapshotAt,
        repos: ['/tmp/deleted-fixture'],
        items: [{ ...queued, id: 'stale-temp-item', repo: '/tmp/deleted-fixture' }],
      }),
      'utf8',
    );
    writeFileSync(join(ashlrDir, 'self-heal-queue.json'), JSON.stringify([queued]), 'utf8');
    writeRunningDaemon(harness.getTmpHome(), [], now.toISOString());

    const s = await withFakeNow(now, () => buildFleetStatus(baseConfig()));

    expect(s.queue.backlogItems).toBe(1);
    expect(s.queue.generatedWork).toMatchObject({
      total: 1,
      selfHeal: 1,
      proposalRepair: 0,
      captureRepairs: 0,
      diagnosticReslices: 0,
      invent: 0,
    });
    expect(s.queue.repos).toMatchObject({
      enrolled: 1,
      existing: 1,
      withBacklog: 1,
      silent: 0,
    });
    expect(s.queue.next).toEqual([
      {
        id: 'repo:self-heal:one',
        title: 'Fix broken test in repo: FAIL src/repo.test.ts: expected true to be false',
        repo,
        source: 'self',
        score: 5,
      },
    ]);
    expect(s.queue.sources).toMatchObject({
      cachedBacklog: {
        provenance: 'persisted-backlog',
        sourceState: 'complete',
        freshness: 'stale',
        visibleItems: 0,
        actionableItems: 0,
      },
      queuedAutonomy: {
        provenance: 'queued-autonomy',
        sourceState: 'complete',
        freshness: 'fresh',
        visibleItems: 1,
        actionableItems: 1,
      },
    });
    expect(s.nextActions?.find((action) => action.id === 'build-backlog')).toMatchObject({
      target: repo,
      detail: expect.stringContaining('Fix broken test in repo'),
    });
    expect(existsSync(join(harness.getTmpHome(), '.ashlr', 'audit'))).toBe(false);
  });

  it('keeps stale cached inventory visible without granting queue or action authority', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const stale = makeBacklogItem(repo, 'repo:goal:stale-visible', 'Stale visible work', 9);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [stale], '2026-07-01T00:00:00.000Z');
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());

    const status = await buildFleetStatus(baseConfig());
    const queueSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');

    expect(status.queue).toMatchObject({
      backlogItems: 1,
      eligibleBacklogItems: 0,
      sources: {
        cachedBacklog: {
          provenance: 'persisted-backlog',
          sourceState: 'complete',
          freshness: 'stale',
          observedAt: '2026-07-01T00:00:00.000Z',
          visibleItems: 1,
          actionableItems: 0,
        },
        queuedAutonomy: {
          provenance: 'queued-autonomy',
          sourceState: 'complete',
          freshness: 'empty',
          visibleItems: 0,
          actionableItems: 0,
        },
      },
    });
    expect(status.queue.next).toBeUndefined();
    expect(status.nextActions?.map((action) => action.id)).not.toContain('build-backlog');
    expect(queueSource).toMatchObject({
      status: 'degraded',
      freshness: 'stale',
      sourceQuality: { badge: 'stale-source', sourcePresent: true },
    });
  });

  it('keeps fresh queued autonomy actionable independently of a stale cached backlog', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const stale = makeBacklogItem(repo, 'repo:goal:stale-shadow', 'Stale cached work', 10);
    const freshQueued: WorkItem = {
      id: 'repo:self-heal:fresh-authority',
      repo,
      source: 'self',
      title: 'Fix broken test in repo: FAIL src/fresh.test.ts: expected true to be false',
      detail:
        'Self-heal: test is RED.\n' +
        'First failure: FAIL src/fresh.test.ts: expected true to be false.\n' +
        'Investigate and verify the suite passes.',
      value: 5,
      effort: 1,
      score: 7,
      tags: ['self-heal', 'test'],
      ts: new Date().toISOString(),
    };
    writeBacklogSnapshot(harness.getTmpHome(), repo, [stale], '2026-07-01T00:00:00.000Z');
    writeFileSync(join(ashlrDir, 'self-heal-queue.json'), JSON.stringify([freshQueued]), 'utf8');
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());

    const status = await buildFleetStatus(baseConfig());
    const queueSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');

    expect(status.queue).toMatchObject({
      backlogItems: 2,
      eligibleBacklogItems: 1,
      sources: {
        cachedBacklog: { freshness: 'stale', visibleItems: 1, actionableItems: 0 },
        queuedAutonomy: {
          provenance: 'queued-autonomy',
          sourceState: 'complete',
          freshness: 'fresh',
          visibleItems: 1,
          actionableItems: 1,
        },
      },
    });
    expect(status.queue.next?.map((item) => item.id)).toEqual([freshQueued.id]);
    expect(status.queue.next?.map((item) => item.id)).not.toContain(stale.id);
    expect(status.nextActions?.find((action) => action.id === 'build-backlog')).toMatchObject({
      target: repo,
      detail: expect.stringContaining('Fix broken test in repo'),
    });
    expect(queueSource).toMatchObject({
      status: 'degraded',
      freshness: 'fresh',
      sourceQuality: { badge: 'degraded-source', sourcePresent: true },
    });
  });

  it('keeps an old durable generated repair actionable from a fresh queued-autonomy observation', async () => {
    await withFakeNow(new Date('2026-07-15T12:00:00.000Z'), async () => {
      const ashlrDir = join(harness.getTmpHome(), '.ashlr');
      const repo = join(harness.getTmpHome(), 'repo');
      const repair = makeTrustedDiagnosticResliceItem(repo, 'feedfacecafe');
      expect(Date.now() - Date.parse(repair.ts)).toBeGreaterThan(24 * 60 * 60 * 1000);
      expect(generatedRepairDispatchState(repair)).toMatchObject({
        applies: true,
        state: 'active',
        dispatchable: true,
      });
      writeBacklogSnapshot(harness.getTmpHome(), repo, [], '2026-07-01T00:00:00.000Z');
      writeFileSync(join(ashlrDir, 'self-heal-queue.json'), JSON.stringify([repair]), 'utf8');
      writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());

      const status = await buildFleetStatus(withRoutableFrontierAndMid());
      const queueSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');

      expect(status.queue).toMatchObject({
        backlogItems: 1,
        eligibleBacklogItems: 1,
        sources: {
          cachedBacklog: { freshness: 'stale', visibleItems: 0, actionableItems: 0 },
          queuedAutonomy: {
            sourceState: 'complete',
            freshness: 'fresh',
            observedAt: '2026-07-15T12:00:00.000Z',
            visibleItems: 1,
            actionableItems: 1,
          },
        },
      });
      expect(status.queue.next?.map((item) => item.id)).toEqual([repair.id]);
      expect(status.nextActions).toContainEqual(expect.objectContaining({
        id: 'build-backlog',
        target: repo,
      }));
      expect(queueSource).toMatchObject({ status: 'degraded', freshness: 'fresh' });
    });
  });

  it('keeps expired ordinary queued autonomy out while stale cached inventory stays non-actionable', async () => {
    await withFakeNow(new Date('2026-07-15T12:00:00.000Z'), async () => {
      const ashlrDir = join(harness.getTmpHome(), '.ashlr');
      const repo = join(harness.getTmpHome(), 'repo');
      const staleCached = makeBacklogItem(repo, 'repo:goal:stale-cached', 'Stale cached work', 9);
      const expiredOrdinary: WorkItem = {
        id: 'repo:self-heal:expired-ordinary',
        repo,
        source: 'self',
        title: 'Fix broken test in repo: FAIL src/expired.test.ts: expected true to be false',
        detail:
          'Self-heal: test is RED.\n' +
          'First failure: FAIL src/expired.test.ts: expected true to be false.\n' +
          'Investigate and verify the suite passes.',
        value: 5,
        effort: 1,
        score: 8,
        tags: ['self-heal', 'test'],
        ts: '2026-06-30T12:00:00.000Z',
      };
      writeBacklogSnapshot(harness.getTmpHome(), repo, [staleCached], '2026-07-01T00:00:00.000Z');
      writeFileSync(join(ashlrDir, 'self-heal-queue.json'), JSON.stringify([expiredOrdinary]), 'utf8');
      writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());

      const status = await buildFleetStatus(baseConfig());
      const queueSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');

      expect(status.queue).toMatchObject({
        backlogItems: 1,
        eligibleBacklogItems: 0,
        sources: {
          cachedBacklog: {
            freshness: 'stale',
            visibleItems: 1,
            actionableItems: 0,
          },
          queuedAutonomy: {
            sourceState: 'complete',
            freshness: 'empty',
            visibleItems: 0,
            actionableItems: 0,
          },
        },
      });
      expect(status.queue.next).toBeUndefined();
      expect(status.nextActions?.map((action) => action.id)).not.toContain('build-backlog');
      expect(queueSource).toMatchObject({
        status: 'degraded',
        freshness: 'stale',
        sourceQuality: { badge: 'stale-source', sourcePresent: true },
      });
    });
  });

  it('scopes default resource sensing to builtin without mutating configuration', async () => {
    const monitor = await import('../src/core/fabric/resource-monitor.js');
    const cfg = baseConfig();
    const before = structuredClone(cfg);
    const observedAt = new Date().toISOString();
    const probe = vi.spyOn(monitor, 'getResourceSnapshot').mockResolvedValue({
      generatedAt: observedAt,
      backends: [{
        backend: 'builtin', availability: 'open', usedPct: null, cap: null,
        capUnit: null, capWindow: null, resetsAt: null, costPerMTokenOut: 0,
        p50LatencyMs: null, snapshotAt: observedAt, reason: 'always available',
        backoffUntilMs: null,
      }],
    });
    try {
      const status = await buildFleetStatus(cfg);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenNthCalledWith(1, {
        ...before, foundry: { allowedBackends: ['builtin'] },
      });
      expect(probe).toHaveBeenNthCalledWith(2, {
        ...before, foundry: { allowedBackends: ['builtin'] },
      });
      expect(cfg).toEqual(before);
      expect(cfg.foundry).toBeUndefined();
      expect(status.backends.map((row) => row.backend)).toEqual(['builtin']);
      expect(status.backends[0]?.resource).toMatchObject({
        availability: 'open', reason: 'always available', snapshotAt: observedAt,
      });
      expect(status.autonomyDirection?.resources).toEqual({
        posture: 'open', constrained: 0, depleted: 0,
      });
    } finally {
      probe.mockRestore();
    }
  });


  it('preserves explicit resource scope and unknown engine fallback without mutating configuration', async () => {
    const monitor = await import('../src/core/fabric/resource-monitor.js');
    const cfg = withFoundry({ allowedBackends: ['claude', 'opencode'], local: { maxConcurrent: 3 } });
    const before = structuredClone(cfg);
    const observedAt = new Date().toISOString();
    const probe = vi.spyOn(monitor, 'getResourceSnapshot').mockResolvedValueOnce({
      generatedAt: observedAt,
      backends: [{
        backend: 'claude', availability: 'exhausted', usedPct: 100, cap: 100,
        capUnit: 'requests', capWindow: '5h', resetsAt: null, costPerMTokenOut: 0,
        p50LatencyMs: null, snapshotAt: observedAt, reason: 'fixture exhausted subscription',
        backoffUntilMs: null,
      }],
    }).mockResolvedValueOnce({
      generatedAt: observedAt,
      backends: [{
        backend: 'claude', availability: 'unknown', usedPct: null, cap: null,
        capUnit: null, capWindow: null, resetsAt: null, costPerMTokenOut: 0,
        p50LatencyMs: null, snapshotAt: observedAt, reason: 'fixture later observation unavailable',
        backoffUntilMs: null,
      }],
    });
    try {
      const status = await buildFleetStatus(cfg);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenNthCalledWith(1, before);
      expect(probe).toHaveBeenNthCalledWith(2, before);
      expect(cfg).toEqual(before);
      expect(status.backends.map((row) => row.backend)).toEqual(['claude', 'opencode']);
      expect(status.backends[0]?.resource).toMatchObject({
        availability: 'exhausted', usedPct: 100, snapshotAt: observedAt,
      });
      expect(status.backends[1]?.resource).toMatchObject({
        availability: 'not-sensed', usedPct: null,
        reason: 'no resource sensor reported this allowed backend',
      });
      expect(status.autonomyDirection?.resources).toEqual({
        posture: 'unknown', constrained: 0, depleted: 0,
      });
    } finally {
      probe.mockRestore();
    }
  });

  it('does not sense ambient resources when the displayed backend list is empty', async () => {
    const monitor = await import('../src/core/fabric/resource-monitor.js');
    const cfg = withFoundry({ allowedBackends: [] });
    const before = structuredClone(cfg);
    const probe = vi.spyOn(monitor, 'getResourceSnapshot').mockRejectedValue(new Error('unexpected resource probe'));
    try {
      const status = await buildFleetStatus(cfg);
      expect(probe).not.toHaveBeenCalled();
      expect(status.backends).toEqual([]);
      expect(status.autonomyDirection?.resources).toEqual({
        posture: 'unknown', constrained: 0, depleted: 0,
      });
      expect(cfg).toEqual(before);
    } finally {
      probe.mockRestore();
    }
  });

  it('retains unknown resource projection when the scoped snapshot rejects', async () => {
    const monitor = await import('../src/core/fabric/resource-monitor.js');
    const cfg = baseConfig();
    const before = structuredClone(cfg);
    const probe = vi.spyOn(monitor, 'getResourceSnapshot').mockRejectedValue(new Error('fixture unavailable'));
    try {
      const status = await buildFleetStatus(cfg);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(probe).toHaveBeenNthCalledWith(1, {
        ...before, foundry: { allowedBackends: ['builtin'] },
      });
      expect(probe).toHaveBeenNthCalledWith(2, {
        ...before, foundry: { allowedBackends: ['builtin'] },
      });
      expect(status.backends[0]?.resource).toMatchObject({
        availability: 'not-sensed', usedPct: null, reason: 'resource snapshot unavailable',
      });
      expect(status.autonomyDirection).toBeUndefined();
      expect(cfg).toEqual(before);
    } finally {
      probe.mockRestore();
    }
  });

  it('reflects allowedBackends — defaults to [builtin] when no foundry', async () => {
    const cfg = baseConfig();
    const s = await buildFleetStatus(cfg);
    expect(s.backends.map((b) => b.backend)).toEqual(['builtin']);
    const builtin = s.backends.find((b) => b.backend === 'builtin')!;
    expect(builtin.dispatchesRecent).toBe(0);
    // No limit configured => unlimited.
    expect(builtin.quota).toBe('unlimited');
  });

  it("includes 'claude' with quota 'unlimited' when allowed but no limit set", async () => {
    const cfg = withFoundry({ allowedBackends: ['builtin', 'claude'] });
    const s = await buildFleetStatus(cfg);
    const names = s.backends.map((b) => b.backend);
    expect(names).toContain('claude');
    const claude = s.backends.find((b) => b.backend === 'claude')!;
    expect(claude.quota).toBe('unlimited');
    expect(claude.dispatchesRecent).toBe(0);
  });

  it('includes resource availability for allowed local backends', async () => {
    const cfg = withFoundry({ allowedBackends: ['builtin', 'local-coder'] });
    const s = await buildFleetStatus(cfg);
    const builtin = s.backends.find((b) => b.backend === 'builtin')!;
    const localCoder = s.backends.find((b) => b.backend === 'local-coder')!;

    expect(builtin.resource?.availability).toBe('open');
    expect(builtin.resource?.reason).toMatch(/always available/i);
    expect(['open', 'near', 'unreachable']).toContain(localCoder.resource?.availability);
    expect(localCoder.resource?.availability).not.toBe('not-sensed');
    expect(localCoder.resource?.cap).toBe(1);
    expect(localCoder.resource?.capUnit).toBe('concurrent');
  });

});