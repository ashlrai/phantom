/**
 * m49.fleet-status-part3.test.ts — M49: fleet control plane + observability (part 3).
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
  writePrivateEvidenceFixtures,
  withWindowsWrongOwnerFile,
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
  'buildFleetStatus — read-only aggregation (M49) — part 3',
  { timeout: process.platform === 'win32' ? 90_000 : 15_000 },
  () => {
  const harness = installM49HomeHarness();


  it('includes autonomy evidence summary when packs exist', async () => {
    expect(persistAutonomyEvidencePack(makeEvidencePack('prop-old', '2026-07-01T00:00:00.000Z'))).toBe(true);
    expect(persistAutonomyEvidencePack(makeEvidencePack('prop-new', '2026-07-02T00:00:00.000Z'))).toBe(true);

    const s = await buildFleetStatus(baseConfig());
    expect(s.autonomy).toMatchObject({
      evidencePacks: 2,
      latestAt: '2026-07-02T00:00:00.000Z',
      allowed: 2,
      denied: 0,
      authorityState: 'ready',
      protocols: { sealedV3: 0, legacy: 2 },
      sourceQuality: { sourceState: 'healthy', complete: true, invalidFiles: 0, unreadableFiles: 0 },
    });
    expect(s.autonomy?.byTier).toMatchObject({ T4: 2 });
    expect(s.autonomy?.recent[0]).toMatchObject({
      proposalId: 'prop-new',
      tier: 'T4',
      action: 'merge-main',
      allowed: true,
      changedFiles: 1,
      changedLines: 1,
    });
  });

  it('counts the complete bounded evidence corpus instead of truncating totals at the recent display limit', async () => {
    // Provision all synthetic evidence fixtures with exact private ACLs in a
    // single pass rather than invoking the full durable writer repeatedly; 9 > 8
    // still exercises the full display-limit truncation contract on Windows
    // while `includes autonomy evidence summary when packs exist` tests the
    // real durable writer end to end.
    const corpusCount = process.platform === 'win32' ? 9 : 205;
    const fixtures = Array.from({ length: corpusCount }, (_, index) => {
      const id = `prop-corpus-${String(index).padStart(3, '0')}`;
      const pack = makeEvidencePack(id, `2026-07-02T00:${String(index % 60).padStart(2, '0')}:00.000Z`);
      return { name: `${id}.json`, content: `${JSON.stringify(pack, null, 2)}\n` };
    });
    writePrivateEvidenceFixtures(harness.getTmpHome(), fixtures);

    const status = await buildFleetStatus(baseConfig());
    expect(status.autonomy).toMatchObject({
      evidencePacks: corpusCount,
      authorityState: 'ready',
      protocols: { sealedV3: 0, legacy: corpusCount },
      sourceQuality: { sourceState: 'healthy', complete: true, filesRead: corpusCount },
    });
    expect(status.autonomy?.recent).toHaveLength(8);
  });

  it.runIf(process.platform === 'win32')(
    'rejects a wrong-owner Windows evidence file while trusting a real writer pack',
    async () => {
      const trustedPack = makeEvidencePack('prop-trusted-writer', '2026-07-02T00:00:00.000Z');
      expect(persistAutonomyEvidencePack(trustedPack)).toBe(true);
      const foreignPack = makeEvidencePack('prop-wrong-owner', '2026-07-02T00:01:00.000Z');
      const [foreignPath] = writePrivateEvidenceFixtures(harness.getTmpHome(), [
        { name: `${foreignPack.proposalId}.json`, content: `${JSON.stringify(foreignPack, null, 2)}\n` },
      ]);
      await withWindowsWrongOwnerFile(foreignPath!, async () => {
        expect(
          assurePrivateStoragePath(foreignPath!, 'file', 'inspect-existing', {
            anchorPath: harness.getTmpHome(),
          }),
        ).toEqual({ ok: false, reason: 'wrong-owner' });
        const status = await buildFleetStatus(baseConfig());
        expect(status.autonomy).toMatchObject({
          evidencePacks: 1,
          authorityState: 'degraded',
          protocols: { sealedV3: 0, legacy: 1 },
          sourceQuality: {
            sourceState: 'degraded',
            complete: false,
            filesRead: 1,
            unreadableFiles: 1,
          },
        });
        expect(status.autonomy?.recent.map((row) => row.proposalId)).toEqual(['prop-trusted-writer']);
      });
    },
  );

  it('surfaces degraded signed evidence as merge authority instead of a healthy zero', async () => {
    const repo = join(harness.getTmpHome(), 'signed-evidence-degraded-repo');
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const proposal = createProposal({
      repo,
      origin: 'agent',
      kind: 'patch',
      title: 'Pending evidence-bound change',
      summary: 'summary',
      diff: docsDiff('pending'),
      engineModel: 'codex:gpt-5.5',
      engineTier: 'frontier',
    });
    expect(proposal.status).toBe('pending');
    writePrivateEvidenceFixtures(harness.getTmpHome(), [
      { name: 'corrupt.json', content: '{not-json\n' },
    ]);

    const status = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification', maxRisk: 'low' },
    }));

    expect(status.autonomy).toMatchObject({
      evidencePacks: 0,
      authorityState: 'degraded',
      protocols: { sealedV3: 0, legacy: 0 },
      sourceQuality: { sourceState: 'degraded', complete: false, invalidFiles: 1 },
    });
    expect(status.autonomousShipReadiness?.evidenceMatrix?.sources)
      .toContainEqual(expect.objectContaining({
        id: 'autonomy-packs',
        label: 'Signed Evidence Authority',
        eligibility: 'withheld',
        status: 'degraded',
      }));
    expect(status.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      topBlocker: { id: 'signed-evidence-degraded', source: 'autonomy-packs' },
      primaryAction: { id: 'inspect-signed-evidence', priority: 'high' },
    });
    expect(status.nextActions).toContainEqual(expect.objectContaining({
      id: 'inspect-signed-evidence',
      priority: 'high',
    }));
    expect(status.missionBrief?.action).toMatchObject({ id: 'inspect-signed-evidence' });
    expect(status.autonomousShipReadiness?.primaryAction?.commands?.[0]?.argv)
      .toEqual(['ashlr', 'fleet', 'evidence', 'doctor', 'autonomy-packs', '--json']);
  });

  it('degrades autonomous ship readiness when ready work depends on a stale source', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], '2026-07-01T00:00:00.000Z');
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    const proposal = createSignedProposal(cfg, {
      title: 'Ready docs change with stale queue',
      diff: docsDiff('stale queue readiness'),
      verifyResult: { passed: true, source: 'manual' },
    });
    recordFrontierShipDecision(proposal);

    const s = await buildFleetStatus(cfg);
    const queueSource = s.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');

    expect(s.autonomousShipReadiness).toMatchObject({
      verdict: 'degraded',
      confidence: 'medium',
      topBlocker: null,
      freshness: { overall: 'stale', staleSources: 1 },
    });
    expect(queueSource).toMatchObject({
      status: 'degraded',
      badge: 'degraded',
      freshness: 'stale',
      sourceQuality: {
        badge: 'stale-source',
        empty: true,
        sourcePresent: true,
      },
    });
    expect(s.autonomousShipReadiness?.sourceSummary.degraded).toBeGreaterThan(0);
    expect(s.autonomousShipReadiness?.sourceQualitySummary?.['stale-source']).toBeGreaterThan(0);
  });

  it('surfaces evidence trust basis in auto-merge readiness', async () => {
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'evidence',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    const diff = docsDiff('evidence');
    createSignedProposal(cfg, {
      title: 'Evidence docs change',
      diff,
      verifyResult: {
        passed: true,
        source: 'auto-merge-preflight',
        ran: [{ kind: 'test', cmd: ['npm', 'test'] }],
        baseBranch: 'main',
        baseHead: '0123456789abcdef0123456789abcdef01234567',
        diffHash: hashDiff(diff),
      },
    });

    const s = await buildFleetStatus(cfg);

    expect(s.autoMergeReadiness).toMatchObject({
      enabled: true,
      trustBasis: 'evidence',
      pending: 1,
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
      authorityByReason: {
        'fresh isolated verification is required by the mutating evidence-mode gate': 1,
      },
      needsVerification: 0,
      blocked: 0,
    });
  });

  it('blocks zero-proposal ship readiness when an enrolled remote cannot be attested', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });

    const remoteHeadSpy = vi.spyOn(inboxMerge, 'resolveRemoteBranchHead')
      .mockReturnValue('0123456789abcdef0123456789abcdef01234567');
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({ authorized: false, reason: 'live branch protection unavailable: fixture' });
    const status = await buildFleetStatus(cfg);
    remoteHeadSpy.mockRestore();
    protectionSpy.mockRestore();

    expect(status.proposals.pending).toBe(0);
    expect(status.autoMergeReadiness).toMatchObject({
      enabled: true,
      pending: 0,
      remoteProtection: {
        required: true,
        configured: 'exact',
        live: 'unavailable',
        coverage: 'complete',
        observedAt: null,
        reposObserved: 1,
        reposRequired: 1,
      },
    });
    expect(status.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      topBlocker: {
        id: 'protected-remote-unavailable',
        source: 'auto-merge',
      },
    });
    const autoMergeSource = status.autonomousShipReadiness?.sources
      .find((source) => source.id === 'auto-merge');
    expect(autoMergeSource).toMatchObject({ status: 'blocked' });
    expect(autoMergeSource?.sourceQuality?.badge).not.toBe('healthy-zero');
    expect(status.nextActions?.map((action) => action.id)).toContain('inspect-protected-remote');
    expect(status.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
    expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
    expect(status.autonomousShipReadiness?.primaryAction).toMatchObject({
      id: 'inspect-protected-remote',
    });
  });

  it('projects an unsafe safe-minimum policy as unavailable protected-remote authority', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    const remoteHeadSpy = vi.spyOn(inboxMerge, 'resolveRemoteBranchHead')
      .mockReturnValue('0123456789abcdef0123456789abcdef01234567');
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({
        authorized: false,
        reason: 'live safe-minimum protected-remote policy unavailable (classic-admin-enforcement-missing): fixture',
      });

    try {
      const status = await buildFleetStatus(cfg);

      expect(status.autoMergeReadiness?.remoteProtection).toMatchObject({
        required: true,
        configured: 'exact',
        live: 'unavailable',
        coverage: 'complete',
        observedAt: null,
      });
      expect(status.autoMergeReadiness?.remoteProtection?.detail)
        .toContain('classic-admin-enforcement-missing');
      expect(status.autonomousShipReadiness?.topBlocker).toMatchObject({
        id: 'protected-remote-unavailable',
        source: 'auto-merge',
      });
      expect(status.nextActions?.map((action) => action.id)).toContain('inspect-protected-remote');
      expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
    } finally {
      remoteHeadSpy.mockRestore();
      protectionSpy.mockRestore();
    }
  });

  it('fails closed on an unknown auto-merge trust basis even with an empty inbox', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'future-unsafe-mode' as never,
        maxRisk: 'low',
      },
    });

    const status = await buildFleetStatus(cfg);

    expect(status.autoMergeReadiness).toMatchObject({
      enabled: true,
      trustBasis: 'tier',
      configurationBlocker: "invalid auto-merge trustBasis 'future-unsafe-mode'",
    });
    expect(status.autonomousShipReadiness?.topBlocker).toMatchObject({
      id: 'auto-merge-configuration-invalid',
      source: 'auto-merge',
    });
    expect(status.nextActions?.map((action) => action.id)).toContain('inspect-auto-merge-configuration');
    expect(status.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
    expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
  });

  it('fails closed on an unknown auto-merge maxRisk value', async () => {
    writeRunningDaemon(harness.getTmpHome());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'extreme' as never,
      },
    });

    const status = await buildFleetStatus(cfg);

    expect(status.autoMergeReadiness?.configurationBlocker).toBe("invalid auto-merge maxRisk 'extreme'");
    expect(status.autonomousShipReadiness?.topBlocker?.id).toBe('auto-merge-configuration-invalid');
    expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
  });

  it('withholds drain authority when a ready proposal cannot observe live protection', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const baseHead = '0123456789abcdef0123456789abcdef01234567';
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    const proposal = createSignedProposal(cfg, {
      title: 'Ready but remote protection unavailable',
      diff: docsDiff('remote unavailable'),
      verifyResult: { passed: true, source: 'manual', baseBranch: 'main', baseHead },
    });
    recordFrontierShipDecision(proposal);
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({ authorized: false, reason: 'live branch protection unavailable: fixture' });

    try {
      const status = await buildFleetStatus(cfg);

      expect(status.autoMergeReadiness).toMatchObject({
        authorityReady: 0,
        remoteMainAuthorityReady: 1,
        authorityBlocked: 1,
        remoteProtection: {
          required: true,
          configured: 'exact',
          live: 'unavailable',
          coverage: 'complete',
          observedAt: null,
          reposObserved: 1,
          reposRequired: 1,
        },
      });
      expect(status.autonomousShipReadiness?.topBlocker).toMatchObject({
        id: 'protected-remote-unavailable',
        source: 'auto-merge',
      });
      expect(status.nextActions?.map((action) => action.id)).toContain('inspect-protected-remote');
      expect(status.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
      expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
    } finally {
      protectionSpy.mockRestore();
    }
  });

  it('does not require protected-main authority for a tier branch-only delivery', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'tier',
        maxRisk: 'low',
        pushToRemote: true,
        midToBranch: true,
      },
    });
    createSignedProposal(cfg, {
      title: 'Mid-tier branch delivery',
      diff: docsDiff('branch only'),
      engineTier: 'mid',
      engineModel: 'local-coder:qwen2.5-coder',
    });
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({ authorized: false, reason: 'must not be consulted for branch-only delivery' });

    try {
      const status = await buildFleetStatus(cfg);

      expect(protectionSpy).not.toHaveBeenCalled();
      expect(status.autoMergeReadiness).toMatchObject({
        authorityReady: 1,
        remoteProtection: { required: false, configured: 'missing' },
      });
      expect(status.nextActions?.map((action) => action.id)).toContain('drain-ready-auto-merges');
      expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(true);
    } finally {
      protectionSpy.mockRestore();
    }
  });

  it('keeps a ready branch lane drainable when an unrelated main lane lacks protection', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const baseHead = '0123456789abcdef0123456789abcdef01234567';
    const cfg = withFoundry({
      mergeAuthority: [{ engine: 'codex', model: 'gpt-5.5' }],
      autoMerge: {
        enabled: true,
        trustBasis: 'tier',
        maxRisk: 'low',
        pushToRemote: true,
        midToBranch: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    createSignedProposal(cfg, {
      title: 'Ready branch lane',
      diff: docsDiff('mixed branch'),
      engineTier: 'mid',
      engineModel: 'local-coder:qwen2.5-coder',
    });
    createSignedProposal(cfg, {
      title: 'Blocked main lane',
      diff: docsDiff('mixed main'),
      verifyResult: { passed: true, source: 'manual', baseBranch: 'main', baseHead },
    });
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({ authorized: false, reason: 'live branch protection unavailable: fixture' });

    try {
      const status = await buildFleetStatus(cfg);

      expect(status.autoMergeReadiness).toMatchObject({
        authorityReady: 1,
        branchAuthorityReady: 1,
        remoteMainAuthorityReady: 1,
        authorityBlocked: 1,
      });
      expect(status.nextActions?.map((action) => action.id)).toContain('drain-ready-auto-merges');
      expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(true);
      expect(status.autonomousShipReadiness?.topBlocker?.id).not.toBe('protected-remote-unavailable');
    } finally {
      protectionSpy.mockRestore();
    }
  });

  it('projects reachable protected-complete authority for a ready main target', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const baseHead = '0123456789abcdef0123456789abcdef01234567';
    const observedAt = new Date().toISOString();
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    const proposal = createSignedProposal(cfg, {
      title: 'Ready with protected remote',
      diff: docsDiff('protected complete'),
      verifyResult: { passed: true, source: 'manual', baseBranch: 'main', baseHead },
    });
    recordFrontierShipDecision(proposal);
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({
        authorized: true,
        evidence: {
          ok: true,
          live: true,
          detail: 'Live branch protection confirmed',
          nameWithOwner: 'ashlrai/fixture',
          repositoryId: 'R_fixture',
          branch: 'main',
          baseHead,
          observedAt,
          requirements: ['required_status_checks'],
          requiredChecks: ['ci/test'],
          requiredCheckBindings: [{ context: 'ci/test', appId: '15368' }],
          policySources: ['classic'],
          policyHash: 'a'.repeat(64),
        },
      });

    try {
      const status = await buildFleetStatus(cfg);

      expect(status.autoMergeReadiness).toMatchObject({
        authorityReady: 1,
        remoteProtection: {
          required: true,
          configured: 'exact',
          live: 'protected',
          coverage: 'complete',
          observedAt,
          reposObserved: 1,
          reposRequired: 1,
        },
      });
      expect(status.autonomousShipReadiness).toMatchObject({ verdict: 'ready', topBlocker: null });
      expect(status.nextActions?.map((action) => action.id)).toContain('drain-ready-auto-merges');
      expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(true);
    } finally {
      protectionSpy.mockRestore();
    }
  });

  it('reports same-family reviewer correlation as a merge-authority blocker', async () => {
    const cfg = withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification', maxRisk: 'low' },
    });
    const proposal = createSignedProposal(cfg, {
      title: 'Correlated Claude review',
      diff: docsDiff('correlated reviewer'),
      engineModel: 'claude:claude-sonnet-4-6',
      engineTier: 'frontier',
      verifyResult: { passed: true, source: 'manual' },
    });
    recordFrontierShipDecision(proposal);
    recordDecision({
      ts: new Date().toISOString(),
      proposalId: proposal.id,
      action: 'verified',
      verdict: 'approved',
      reason: 'EDV confirmed',
    });

    const status = await buildFleetStatus(cfg);

    expect(status.autoMergeReadiness).toMatchObject({
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
      authorityByReason: {
        'verification gate: reviewer independence denied: producer and reviewer are both claude family': 1,
      },
    });
    expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
  });

  it('expires stale live-protection observations before granting drain authority', async () => {
    const baseHead = '0123456789abcdef0123456789abcdef01234567';
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    const proposal = createSignedProposal(cfg, {
      title: 'Ready with stale protection',
      diff: docsDiff('stale protection'),
      verifyResult: { passed: true, source: 'manual', baseBranch: 'main', baseHead },
    });
    recordFrontierShipDecision(proposal);
    const protectionSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority')
      .mockResolvedValue({
        authorized: true,
        evidence: {
          ok: true,
          live: true,
          detail: 'stale fixture',
          nameWithOwner: 'ashlrai/fixture',
          repositoryId: 'R_fixture',
          branch: 'main',
          baseHead,
          observedAt: '2026-01-01T00:00:00.000Z',
          requirements: ['required_status_checks'],
          requiredChecks: ['ci/test'],
          requiredCheckBindings: [{ context: 'ci/test', appId: '15368' }],
          policySources: ['classic'],
          policyHash: 'a'.repeat(64),
        },
      });

    try {
      const status = await buildFleetStatus(cfg);
      expect(status.autoMergeReadiness).toMatchObject({
        authorityReady: 0,
        remoteMainAuthorityReady: 1,
        authorityBlocked: 1,
        remoteProtection: { live: 'unavailable', detail: 'live protected-remote observation is missing or stale' },
      });
      expect(status.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
      expect(status.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
    } finally {
      protectionSpy.mockRestore();
    }
  });

  it('withholds evidence-mode drain readiness when the decisions source is degraded', async () => {
    writeRunningDaemon(harness.getTmpHome());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'evidence',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    const diff = docsDiff('degraded evidence source');
    createSignedProposal(cfg, {
      title: 'Evidence docs change with degraded decisions',
      diff,
      verifyResult: {
        passed: true,
        source: 'auto-merge-preflight',
        ran: [{ kind: 'test', cmd: ['npm', 'test'] }],
        baseBranch: 'main',
        baseHead: '0123456789abcdef0123456789abcdef01234567',
        diffHash: hashDiff(diff),
      },
    });
    const decisions = join(process.env.ASHLR_HOME!, 'decisions');
    mkdirSync(decisions, { recursive: true, mode: 0o700 });
    writeFileSync(join(decisions, `${new Date().toISOString().slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const s = await buildFleetStatus(cfg);

    expect(s.autoMergeReadiness).toMatchObject({
      trustBasis: 'evidence',
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
      authorityByReason: {
        'fresh isolated verification is required by the mutating evidence-mode gate': 1,
      },
    });
    expect(s.decisionsSource).toMatchObject({ sourceState: 'degraded', complete: false });
    expect(s.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
    expect(s.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
  });

  it('treats evidence-mode verification without current diff binding as needing reverify', async () => {
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'evidence',
        maxRisk: 'low',
        pushToRemote: true,
        protectedRemote: {
          branchProtection: true,
          requiredChecks: [{ context: 'ci/test', appId: '15368' }],
        },
      },
    });
    createSignedProposal(cfg, {
      title: 'Evidence docs change without diff binding',
      diff: docsDiff('evidence stale'),
      verifyResult: {
        passed: true,
        source: 'auto-merge-preflight',
        baseBranch: 'main',
        baseHead: '0123456789abcdef0123456789abcdef01234567',
      },
    });

    const s = await buildFleetStatus(cfg);

    expect(s.autoMergeReadiness).toMatchObject({
      enabled: true,
      trustBasis: 'evidence',
      pending: 1,
      preflightReady: 0,
      authorityReady: 0,
      authorityBlocked: 0,
      needsVerification: 1,
      blocked: 0,
    });
    expect(s.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
    expect(s.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
  });

it('selects each remote target before fleetwide observation and retains a later unavailable target', async () => {
  const first = join(harness.getTmpHome(), 'repo');
  const second = join(harness.getTmpHome(), 'second');
  const now = new Date().toISOString();
  writeBacklogSnapshot(harness.getTmpHome(), first, [], now);
  mkdirSync(second, { recursive: true });
  writeEnrollmentFixture(harness.getTmpHome(), [first, second]);
  writeRunningDaemon(harness.getTmpHome(), [], now);
  const config = withFoundry({ autoMerge: { enabled: true, trustBasis: 'evidence', maxRisk: 'low', pushToRemote: true,
    protectedRemotes: [first, second].map((_repo, index) => ({ nameWithOwner: `ashlrai/repo${index}`,
      repositoryId: `R_${index}`, defaultBranch: 'main', operation: 'protected-pr-handoff-v1', branchProtection: true,
      requiredChecks: [{ context: 'ci/test', appId: String(index + 1) }], observedRulesetBypassActors: [] })) } });
  const selected: string[] = [];
  const signalSpy = vi.spyOn(inboxMerge, 'evaluateEvidenceRemoteProtectionSignal').mockImplementation((_cfg, repo) => {
    if (repo) selected.push(repo);
    return { ok: Boolean(repo), expectationMode: repo ? 'exact' : 'missing', detail: 'fixture per-target selection',
      requiredChecks: ['ci/test'], requiredCheckBindings: [{ context: 'ci/test', appId: repo === first ? '1' : '2' }] };
  });
  const head = 'a'.repeat(40);
  const headSpy = vi.spyOn(inboxMerge, 'resolveRemoteBranchHead').mockReturnValue(head);
  const liveSpy = vi.spyOn(inboxMerge, 'evaluateLiveProtectedRemoteAuthority').mockImplementation(async (repo) => ({
    authorized: true, evidence: { ok: true, live: true, detail: 'observed fixture', nameWithOwner: 'ashlrai/fixture',
      repositoryId: 'R_fixture', branch: 'main', baseHead: head, observedAt: now, requirements: ['required_status_checks'],
      requiredChecks: ['ci/test'], requiredCheckBindings: [{ context: 'ci/test', appId: repo === first ? '1' : '2' }],
      policySources: ['ruleset'], policyHash: 'b'.repeat(64), operation: 'protected-pr-handoff-v1', observedRulesetBypassActors: [] } }));
  try {
    const current = await buildFleetStatus(config);
    expect(new Set(selected)).toEqual(new Set([first, second]));
    expect(liveSpy.mock.calls.map(([repo]) => repo).sort()).toEqual([first, second].sort());
    expect(current.autoMergeReadiness?.remoteProtection).toMatchObject({ configured: 'exact', live: 'protected',
      coverage: 'complete', reposObserved: 2, reposRequired: 2, observedAt: now });
    liveSpy.mockImplementation(async (repo) => repo === second ? { authorized: false, reason: 'live branch protection unavailable: HTTP 403 fixture' } : {
      authorized: true, evidence: { ok: true, live: true, detail: 'observed fixture', nameWithOwner: 'ashlrai/fixture',
        repositoryId: 'R_fixture', branch: 'main', baseHead: head, observedAt: now, requirements: ['required_status_checks'],
        requiredChecks: ['ci/test'], requiredCheckBindings: [{ context: 'ci/test', appId: '1' }], policySources: ['ruleset'],
        policyHash: 'b'.repeat(64), operation: 'protected-pr-handoff-v1', observedRulesetBypassActors: [] } });
    const unavailable = await buildFleetStatus(config);
    expect(unavailable.autoMergeReadiness?.remoteProtection).toMatchObject({ live: 'unavailable', coverage: 'complete',
      reposObserved: 2, observedAt: null });
    expect(unavailable.autonomyEffectiveness?.canAutoMergeNow).toBe(false);
  } finally { signalSpy.mockRestore(); headSpy.mockRestore(); liveSpy.mockRestore(); }
});


  it('dispatchesRecent reflects recorded quota uses', async () => {
    const backend: EngineId = 'claude';
    const cfg = withFoundry({ allowedBackends: [backend] });

    if (process.platform === 'win32') {
      ensurePrivateFleetDir(harness.getTmpHome());
    }
    recordUse(backend);
    recordUse(backend);
    recordUse(backend);

    const s = await buildFleetStatus(cfg);
    const claude = s.backends.find((b) => b.backend === backend)!;
    expect(claude.dispatchesRecent).toBe(3);
  });

  it("evaluates quota status when a limit is configured", async () => {
    const backend: EngineId = 'claude';
    const cfg = withFoundry({
      allowedBackends: [backend],
      limits: { [backend]: { window: '1d', max: 2 } },
    });

    if (process.platform === 'win32') {
      ensurePrivateFleetDir(harness.getTmpHome());
    }
    // 2 uses against a max of 2 => at/over the cap => 'over'.
    expect(reserveFleetQuotaUse(backend, cfg, 'status-attempt-1').launchAuthorized).toBe(true);
    expect(reserveFleetQuotaUse(backend, cfg, 'status-attempt-2').launchAuthorized).toBe(true);
    recordUse(backend);
    recordUse(backend);

    const s = await buildFleetStatus(cfg);
    const claude = s.backends.find((b) => b.backend === backend)!;
    expect(claude.dispatchesRecent).toBe(2);
    expect(claude.quota).toBe('over');
  });

  it('never reports quota healthy when strict reservation authority is corrupt', async () => {
    const backend: EngineId = 'claude';
    const cfg = withFoundry({
      allowedBackends: [backend],
      limits: { [backend]: { window: '1h', max: 5 } },
    });
    const authorityPath = fleetQuotaReservationPath();
    mkdirSync(dirname(authorityPath), { recursive: true });
    if (process.platform !== 'win32') chmodSync(dirname(authorityPath), 0o700);
    writeFileSync(authorityPath, '{ corrupt authority', 'utf8');
    if (process.platform !== 'win32') chmodSync(authorityPath, 0o600);

    const status = await buildFleetStatus(cfg);
    expect(status.backends.find((entry) => entry.backend === backend)?.quota).toBe('over');
  });

  it('reports killed:true when the kill switch is set', async () => {
    setKill(true);
    const s = await buildFleetStatus(baseConfig());
    expect(s.killed).toBe(true);
  });

  it('includes shared queue health when filesystem coordination is enabled', async () => {
    const sharedPath = join(harness.getTmpHome(), 'shared-queue');
    const store = new SharedStore(sharedPath, 20_000);
    expect(store.claimItems(['owned', 'other'], 1, 'machine-A')).toEqual(['owned']);
    expect(store.claimItems(['other'], 1, 'machine-B')).toEqual(['other']);

    const cfg: AshlrConfig = {
      ...baseConfig(),
      fleet: {
        sharedQueue: {
          mode: 'filesystem',
          path: sharedPath,
          machineId: 'machine-A',
          leaseMs: 20_000,
          trustedCoherentStorage: true,
        },
      },
    };

    const s = await buildFleetStatus(cfg);
    expect(s.queue.shared).toMatchObject({
      enabled: true,
      mode: 'filesystem',
      path: sharedPath,
      machineId: 'machine-A',
      leaseMs: 20_000,
      readable: true,
      trustedCoherentStorage: true,
      authorityReady: true,
      capability: expect.objectContaining({
        scope: 'local-primitives-only',
        verified: true,
      }),
      activeClaims: 2,
      ownedClaims: 1,
      reclaimableClaims: 0,
    });
    expect(s.queue.shared?.claimsByMachine).toEqual([
      { machineId: 'machine-A', active: 1, expired: 0 },
      { machineId: 'machine-B', active: 1, expired: 0 },
    ]);
    expect(s.queue.shared?.claimSamples).toEqual([
      expect.objectContaining({
        itemId: 'owned',
        machineId: 'machine-A',
        state: 'active',
        owned: true,
      }),
      expect.objectContaining({
        itemId: 'other',
        machineId: 'machine-B',
        state: 'active',
        owned: false,
      }),
    ]);
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('claim sample:');
    expect(formatted).toContain('owned:active/owned');
    expect(formatted).toContain('other:active/machine-B');
  });

  it('fails shared queue authority closed without removing hardlink recovery residue', async () => {
    const sharedPath = join(harness.getTmpHome(), 'shared-queue-recovery');
    const store = new SharedStore(sharedPath, 20_000);
    expect(store.claimItems(['attested'], 1, 'machine-A')).toEqual(['attested']);

    const lockPath = join(sharedPath, 'ashlr-fleet-queue.json.lock');
    const recoveryPath = join(sharedPath, 'ashlr-fleet-queue.json.lock.recovery');
    const residue = 'operator recovery required\n';
    writeFileSync(lockPath, residue, 'utf8');
    linkSync(lockPath, recoveryPath);
    expect(statSync(lockPath).nlink).toBe(2);

    const cfg: AshlrConfig = {
      ...baseConfig(),
      fleet: {
        sharedQueue: {
          mode: 'filesystem',
          path: sharedPath,
          machineId: 'machine-A',
          leaseMs: 20_000,
          trustedCoherentStorage: true,
        },
      },
    };

    const status = await buildFleetStatus(cfg);

    expect(status.queue.shared).toMatchObject({
      readable: true,
      trustedCoherentStorage: true,
      authorityReady: false,
      capability: { checked: true, verified: true, failure: null },
      lock: {
        present: true,
        links: 2,
        recoveryRequired: true,
      },
    });
    expect(readFileSync(lockPath, 'utf8')).toBe(residue);
    expect(readFileSync(recoveryPath, 'utf8')).toBe(residue);
    expect(statSync(lockPath).nlink).toBe(2);
    expect(statSync(recoveryPath).nlink).toBe(2);
  });

  it('reports an absent configured shared queue as unverified without creating its path', async () => {
    const sharedPath = join(harness.getTmpHome(), 'missing-shared-queue');
    expect(existsSync(sharedPath)).toBe(false);

    const cfg: AshlrConfig = {
      ...baseConfig(),
      fleet: {
        sharedQueue: {
          mode: 'filesystem',
          path: sharedPath,
          machineId: 'machine-A',
          trustedCoherentStorage: true,
        },
      },
    };

    const status = await buildFleetStatus(cfg);

    expect(status.queue.shared).toMatchObject({
      path: sharedPath,
      readable: true,
      trustedCoherentStorage: true,
      authorityReady: false,
      capability: {
        scope: 'local-primitives-only',
        checked: false,
        verified: false,
        failure: 'unavailable',
      },
      lock: { present: false },
    });
    expect(existsSync(sharedPath)).toBe(false);
  });

  it('surfaces daemon spend guard active work without exposing the guard token', async () => {
    await withFakeNow(new Date('2026-07-03T00:10:00.000Z'), async () => {
      const armed = armDaemonSpendGuard({
        itemIds: ['active-item-a', 'active-item-b'],
        daemonStartedAt: null,
        budgetDay: '2026-07-03',
        dailyBudgetUsd: 1,
        spentUsdAtArm: 0,
        reservedUsd: 1,
        now: new Date('2026-07-03T00:10:00.000Z'),
      });
      expect(armed.ok).toBe(true);
      if (!armed.ok) return;
      vi.setSystemTime(new Date('2026-07-03T00:12:30.000Z'));

      const s = await buildFleetStatus(baseConfig());

      expect(s.queue.activeWork).toMatchObject({
        source: 'daemon-spend-guard',
        exists: true,
        malformed: false,
        pid: process.pid,
        hostname: hostname(),
        armedAt: '2026-07-03T00:10:00.000Z',
        ageMs: 150_000,
        itemCount: 2,
        itemIds: ['active-item-a', 'active-item-b'],
      });
      expect(JSON.stringify(s.queue.activeWork)).not.toContain(armed.guard.token);
      const formatted = formatFleetStatus(s);
      expect(formatted).toContain('active work:');
      expect(formatted).toContain('armed / 2 item(s) / age 2m');
      expect(formatted).toContain('active ids:    active-item-a, active-item-b');
      expect(clearDaemonSpendGuard(armed.guard.token).ok).toBe(true);
    });
  });

});