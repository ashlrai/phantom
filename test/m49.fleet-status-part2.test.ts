/**
 * m49.fleet-status-part2.test.ts — M49: fleet control plane + observability (part 2).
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
  'buildFleetStatus — read-only aggregation (M49) — part 2',
  { timeout: process.platform === 'win32' ? 90_000 : 15_000 },
  () => {
  const harness = installM49HomeHarness();

  it('reports recent concurrent dispatch manifests from the append-only ledger', async () => {
    recordDispatchManifest({
      schemaVersion: 1,
      manifestId: 'dm-test-1',
      ts: '2026-07-10T00:00:00.000Z',
      machineId: 'machine-A',
      mode: 'concurrent',
      dryRun: false,
      claimedItemIds: ['item-a', 'item-b', 'item-c'],
      assignments: [
        {
          itemId: 'item-a',
          source: 'todo',
          repo: '/repo/a',
          title: 'First task',
          backend: 'codex',
        },
        {
          itemId: 'item-b',
          source: 'todo',
          repo: '/repo/a',
          title: 'Second task',
          backend: 'codex',
        },
      ],
      unassigned: [{ itemId: 'item-c', reason: 'no-slots' }],
      slots: { codex: 2 },
      backendCounts: { codex: 2 },
      resourceSnapshotAt: '2026-07-10T00:00:00.000Z',
      counts: { claimed: 3, assigned: 2, unassigned: 1 },
    });

    const s = await buildFleetStatus(baseConfig());

    expect(s.dispatchManifests).toMatchObject({
      events: 1,
      latestAt: '2026-07-10T00:00:00.000Z',
      assigned: 2,
      unassigned: 1,
      byBackend: [{ backend: 'codex', assignments: 2 }],
    });
    expect(s.dispatchManifestSource).toMatchObject({
      sourceState: 'healthy',
      complete: true,
      rowsScanned: 1,
      invalidRows: 0,
    });
    expect(s.dispatchManifests?.recent[0]).toMatchObject({
      manifestId: 'dm-test-1',
      assigned: 2,
      unassigned: 1,
      backends: { codex: 2 },
    });

    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('manifests: 1 event(s), assigned 2, unassigned 1');
    expect(formatted).toContain('manifest source: healthy;');
    expect(formatted).toContain('manifest backends: codex:2');
    expect(s.autonomousShipReadiness?.evidenceMatrix?.sources.find(
      (source) => source.id === 'dispatch-manifests',
    )).toMatchObject({ eligibility: 'not-applicable', evidenceRole: 'forensics' });
  });

  it('keeps complete Best-of-N evidence observational when candidate racing is enabled', async () => {
    const now = new Date().toISOString();
    if (process.platform === 'win32') {
      mkdirSync(join(ensurePrivateAshlrDir(harness.getTmpHome()), 'best-of-n'), { recursive: true, mode: 0o700 });
    }
    recordBestOfN({
      ts: now,
      source: 'todo',
      repo: '/repo/a',
      n: 1,
      winnerIndex: 0,
      winnerProposalId: 'proposal-best',
      totalCostUsd: 0.01,
      candidates: [{
        index: 0,
        engine: 'codex',
        model: 'gpt-5.5',
        score: 1,
        proposalId: 'proposal-best',
        won: true,
      }],
    });

    const status = await buildFleetStatus(withFoundry({ bestOfN: 2 }));
    expect(status.bestOfNSource).toMatchObject({
      sourceState: 'healthy', complete: true, invalidRows: 0, rowsScanned: 1,
    });
    expect(status.autonomousShipReadiness?.evidenceMatrix?.sources.find(
      (source) => source.id === 'best-of-n',
    )).toMatchObject({
      category: 'evidence', evidenceRole: 'learning', eligibility: 'observational', applicability: 'optional',
      status: 'healthy', evidenceQuality: { complete: true, rowsScanned: 1, invalidRows: 0 },
    });
  });

  it('withholds concurrent manifest aggregates when their source is partial', async () => {
    const event = {
      schemaVersion: 1 as const,
      manifestId: 'dm-partial',
      ts: '2026-07-10T00:00:00.000Z',
      mode: 'concurrent' as const,
      dryRun: false,
      claimedItemIds: ['item-a'],
      assignments: [{ itemId: 'item-a', source: 'todo' as const, repo: '/repo/a', title: 'A', backend: 'codex' as const }],
      unassigned: [],
      slots: { codex: 1 },
      backendCounts: { codex: 1 },
      counts: { claimed: 1, assigned: 1, unassigned: 0 },
    };
    recordDispatchManifest(event);
    const file = join(process.env.ASHLR_HOME!, 'dispatch-manifests', '2026-07-10.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}not-json\n`, 'utf8');

    const status = await buildFleetStatus(withFoundry({ fabric: { concurrentDispatch: true } }));
    expect(status.dispatchManifestSource).toMatchObject({ sourceState: 'degraded', complete: false, invalidRows: 1 });
    expect(status.dispatchManifests).toBeUndefined();
    expect(formatFleetStatus(status)).toContain('manifest source: degraded (partial);');
    expect(status.autonomousShipReadiness?.evidenceMatrix).not.toMatchObject({ state: 'degraded' });
    expect(status.autonomousShipReadiness?.evidenceMatrix?.sources.find(
      (source) => source.id === 'dispatch-manifests',
    )).toMatchObject({ evidenceRole: 'forensics', eligibility: 'observational', status: 'degraded' });
    expect(status.nextActions?.find((action) => action.id === 'inspect-learning-evidence'))
      .toBeUndefined();
  });

  it('reports durable global workspace action telemetry from the append-only ledger', async () => {
    const now = new Date().toISOString();
    const repo = join(harness.getTmpHome(), 'repo-a');
    const staleFixtureRepo = join(harness.getTmpHome(), 'deleted-fixture');
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(harness.getTmpHome(), '.ashlr'), { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo, staleFixtureRepo]);
    const genomeDir = join(harness.getTmpHome(), '.ashlr', 'genome');
    mkdirSync(genomeDir, { recursive: true });
    writeFileSync(
      join(genomeDir, 'hub.jsonl'),
      [
        {
          id: 'ctx-one',
          project: 'ashlr-hub',
          source: 'hub',
          title: 'Context telemetry',
          text: 'Fleet context efficiency reads workspace attention without storing raw prompts.',
          tags: ['context'],
          ts: now,
        },
        {
          id: 'ctx-two',
          project: 'phantom-secrets',
          source: 'hub',
          title: 'Phantom boundary',
          text: 'Phantom owns real keys while Hub consumes only metadata and scrubbed outputs.',
          tags: ['phantom'],
          ts: now,
        },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    );
    const baseEvent: AgentActionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'no-proposal',
      action: 'daemon:dispatch',
      summary: 'local-coder empty-diff for Improve proposal yield',
      repo,
      itemId: 'item-a',
      source: 'todo',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      reason: 'agent returned no diff',
      spentUsd: 0.001,
    };
    recordAgentAction([
      baseEvent,
      { ...baseEvent, itemId: 'item-b', kind: 'tick', outcome: 'ok', action: 'daemon:tick', summary: 'tick ok', backend: null, repo: undefined },
      {
        ...baseEvent,
        itemId: 'item-c',
        outcome: 'proposal-created',
        action: 'daemon:dispatch',
        proposalId: 'prop-c',
        backend: 'codex',
        tier: 'frontier',
        model: 'gpt-5.5',
        summary: 'codex proposal-created for Improve proposal yield',
      },
      {
        ...baseEvent,
        repo: staleFixtureRepo,
        itemId: 'item-stale',
        outcome: 'failed',
        action: 'daemon:dispatch',
        summary: 'stale fixture repo should not shape fleet workspace attention',
      },
    ]);

    const s = await buildFleetStatus(baseConfig());

    expect(s.workspace).toMatchObject({
      eventCount: 3,
      proposalEvents: 1,
      noProposalEvents: 1,
      diagnosticNoProposalEvents: 1,
      policySuppressedEvents: 0,
      diagnosticProposalRate: 0.5,
      diagnosticNoProposalRate: 0.5,
      activeMachines: ['m49'],
    });
    expect(s.workspace?.byAction).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'dispatch', count: 2 }),
        expect.objectContaining({ key: 'tick', count: 1 }),
      ]),
    );
    expect(s.workspace?.recentActions[0]).toMatchObject({ proposalId: 'prop-c' });
    expect(s.contextEfficiency).toMatchObject({
      posture: 'watch',
      signals: {
        workspaceEvents: 3,
        activeRepos: 1,
        memoryEntries: 2,
        hubMemoryEntries: 2,
        retrievalPosture: 'available',
        reflectionEvents: 0,
        proposalRate: null,
      },
      risks: [
        expect.objectContaining({ id: 'reflection-missing', severity: 'low' }),
      ],
    });
    expect(s.contextEfficiency?.recommendations[0]).toContain('compression');

    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('Global workspace:');
    expect(formatted).toContain('outcomes:  proposals 1, no-proposal 1, policy-suppressed 0');
    expect(formatted).toContain('learning:  diagnostic proposal rate 50%');
    expect(formatted).toContain('events:    3');
    expect(formatted).toContain('proposals 1, no-proposal 1');
    expect(formatted).toContain('Context efficiency:');
    expect(formatted).toContain('posture:   watch');
    expect(formatted).toContain('memory:    2 entries');
  });

  it('keeps raw action prose out of Fleet Status JSON', async () => {
    const rawCanary = 'RAW_CUSTOMER_STDOUT_CANARY_7f8a91 ordinary private text';
    const repo = join(harness.getTmpHome(), 'privacy-repo');
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(harness.getTmpHome(), '.ashlr'), { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    recordAgentAction({
      schemaVersion: 1,
      ts: new Date().toISOString(),
      machineId: 'm49-privacy',
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'no-proposal',
      action: 'daemon:dispatch',
      summary: rawCanary,
      repo,
      itemId: 'privacy-item',
      source: 'todo',
      backend: 'codex',
      tier: 'frontier',
      routeSnapshot: {
        backend: 'codex',
        tier: 'frontier',
        assignedBy: 'router',
        reason: rawCanary,
      },
      reason: rawCanary,
      tags: [rawCanary],
    });

    const status = await buildFleetStatus(baseConfig());
    const encoded = JSON.stringify(status);

    expect(encoded).not.toContain(rawCanary);
    expect(status.workspace?.recentActions[0]).toMatchObject({
      action: 'daemon:dispatch',
      outcome: 'no-proposal',
    });
    expect(status.workspace?.recentActions[0]).not.toHaveProperty('reason');
    expect(status.workspace?.recentActions[0]?.summary)
      .toMatch(/^daemon:dispatch outcome=no-proposal backend=codex source=todo ref=[a-f0-9]{12}$/);
    expect(status.workspace?.recentActions[0]?.proseDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('reports attempt coverage from joined metadata-only ledgers', async () => {
    const now = settledLearningTimestamp();
    const attemptId = 'attempt-00000000-0000-4000-8000-000000000031';
    const trajectoryId = `run:${attemptId}`;
    const repo = join(harness.getTmpHome(), 'repo-attempts');
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    const itemId = 'repo-attempts:goal:coverage';
    const proposal = createSignedProposal(cfg, {
      title: 'Attempt coverage docs change',
      diff: docsDiff('attempt coverage'),
      verifyResult: { passed: true, source: 'manual' },
    });
    proposal.createdAt = now;
    writeFileSync(
      join(harness.getTmpHome(), '.ashlr', 'inbox', `${proposal.id}.json`),
      JSON.stringify(proposal),
      'utf8',
    );

    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], now);
    recordDispatchProduction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId,
      source: 'goal',
      repo,
      title: 'Attempt coverage docs change',
      backend: 'codex',
      tier: 'frontier',
      model: 'gpt-5.5',
      assignedBy: 'daemon',
      routeReason: 'resource-aware codex route',
      outcome: 'proposal-created',
      proposalCreated: true,
      proposalId: proposal.id,
      attemptId,
      runId: 'run-attempt-coverage',
      trajectoryId,
      routeSnapshot: {
        backend: 'codex',
        tier: 'frontier',
        model: 'gpt-5.5',
        assignedBy: 'daemon',
        reason: 'resource-aware codex route',
        routerPolicyVersion: ROUTER_POLICY_VERSION,
      },
      runEventSummary: {
        runId: 'run-attempt-coverage',
        status: 'done',
        outcome: 'proposal-created',
        proposalCreated: true,
        proposalId: proposal.id,
        actionCounts: { proposalCreated: 1, diffFiles: 1 },
      },
      routerPolicyVersion: ROUTER_POLICY_VERSION,
      learningEpoch: now.slice(0, 10),
      spentUsd: 0.002,
      reason: 'proposal filed',
      basis: 'run-proposal-outcome',
    });
    recordAgentAction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'proposal-created',
      action: 'daemon:dispatch',
      summary: 'codex proposal-created for Attempt coverage docs change',
      repo,
      itemId,
      source: 'goal',
      proposalId: proposal.id,
      runId: 'run-attempt-coverage',
      trajectoryId,
      backend: 'codex',
      tier: 'frontier',
      model: 'gpt-5.5',
      reason: 'proposal filed',
      spentUsd: 0.002,
    });
    recordDecision({
      ts: now,
      proposalId: proposal.id,
      workItemId: itemId,
      runId: 'run-attempt-coverage',
      trajectoryId,
      action: 'judged',
      verdict: 'ship',
      reason: 'metadata-only approval',
    });
    expect(persistAutonomyEvidencePack(makeEvidencePack(proposal.id, now))).toBe(true);
    recordOutcome(itemId, 'diff', now);
    recordSkillUseEvent({
      schemaVersion: 1,
      eventId: 'skill-use:attempt-coverage-private',
      ts: now,
      skillId: 'skill.private.attempt-coverage',
      skillRevision: 1,
      contentHash: 'a'.repeat(64),
      selectedAt: now,
      skillPolicyVersion: 'verified-skills-v1',
      mode: 'shadow',
      stage: 'selected',
      outcome: 'unknown',
      rank: 0,
      score: 1,
      reason: 'private observe-only selection',
      proposalId: proposal.id,
      runId: 'run-attempt-coverage',
      trajectoryId,
    });
    expect(readSkillUseEvents({ limit: 10 })).toHaveLength(1);
    const postMergePath = postMergeObservationLedgerPath();
    mkdirSync(dirname(postMergePath), { recursive: true, mode: 0o700 });
    writeFileSync(postMergePath, '', { encoding: 'utf8', mode: 0o600 });

    const s = await buildFleetStatus(cfg);

    expect(s.attemptCoverage).toMatchObject({
      windowHours: 24,
      attempts: 1,
      coverage: {
        agentAction: { count: 1, rate: 1 },
        outcomeRecord: { count: 1, rate: 1 },
        decision: { count: 1, rate: 1 },
        evidence: { count: 1, rate: 1 },
        worked: { count: 1, rate: 1 },
      },
      causalCoverage: {
        trajectoryId: { count: 1, rate: 1 },
        routeSnapshot: { count: 1, rate: 1 },
        runEventSummary: { count: 1, rate: 1 },
        routerPolicyVersion: { count: 1, rate: 1 },
        currentRouterPolicyVersion: { count: 1, rate: 1 },
        learningEpoch: { count: 1, rate: 1 },
        currentLearningEpoch: { count: 1, rate: 1 },
        labelAuthoritative: { count: 0, rate: 0 },
        currentAuthoritativeLabel: { count: 0, rate: 0 },
      },
      causalWeak: {
        weak: false,
      },
      production: {
        attempts: 1,
        proposalCreated: 1,
        policySuppressed: 0,
        diagnosticAttempts: 1,
        diagnosticNoProposal: 0,
        diagnosticProposalRate: 1,
        diagnosticNoProposalRate: 0,
      },
      gaps: [],
    });
    expect(s.attemptCoverage?.recent[0]).toMatchObject({
      ref: expect.stringMatching(/^attempt:[a-f0-9]{12}$/),
      outcome: 'proposal-created',
      backend: 'codex',
      learningKind: 'proposal-created',
      diagnosticAttempt: true,
      policySuppressed: false,
      coverage: {
        agentAction: true,
        outcomeRecord: true,
        decision: true,
        evidence: true,
        worked: true,
      },
      causalCoverage: {
        trajectoryId: true,
        routeSnapshot: true,
        runEventSummary: true,
        routerPolicyVersion: true,
        currentRouterPolicyVersion: true,
        learningEpoch: true,
        currentLearningEpoch: true,
        labelAuthoritative: false,
        currentAuthoritativeLabel: false,
      },
    });
    expect(s.attemptCoverage?.recent[0]).not.toHaveProperty('repo');
    expect(s.attemptCoverage?.recent[0]).not.toHaveProperty('itemId');
    expect(s.attemptCoverage?.recent[0]).not.toHaveProperty('proposalId');
    expect(s.trajectoryLearning).toMatchObject({
      windowHours: 24,
      trajectories: 1,
      population: { observed: 1, learningEligible: 1, incomplete: 0, degraded: 0 },
      terminalOutcomes: {
        pending: 1,
      },
      coverage: {
        dispatch: { count: 1, rate: 1 },
        proposal: { count: 1, rate: 1 },
        evidence: { count: 1, rate: 1 },
        decision: { count: 1, rate: 1 },
        agentAction: { count: 1, rate: 1 },
      },
      routeSpine: {
        dispatchToDecision: { count: 1, rate: 1 },
        dispatchToEvidence: { count: 1, rate: 1 },
        dispatchToMerge: { count: 0, rate: 0 },
      },
      gaps: [],
      skillObservation: {
        sampleState: 'insufficient-sample',
      },
    });
    expect(s.trajectoryLearning?.coverage).not.toHaveProperty('skillUse');
    expect(s.trajectoryLearning?.skillObservation).not.toHaveProperty('joined');
    expect(s.trajectoryLearning?.skillObservation).not.toHaveProperty('unjoined');
    expect(s.trajectoryLearning?.skillObservation).not.toHaveProperty('conflicting');
    expect(s.trajectoryLearning?.skillObservation).not.toHaveProperty('observedTrajectoryCoverage');
    expect(s.trajectoryLearning?.skillObservation).not.toHaveProperty('modeCounts');
    expect(s.trajectoryLearning?.skillObservation).not.toHaveProperty('stageCounts');
    expect(s.trajectoryLearning?.recent[0]).toMatchObject({
      ref: expect.stringMatching(/^trajectory:[a-f0-9]{12}$/),
      terminalOutcome: 'pending',
      backend: 'codex',
      source: 'goal',
      coverage: {
        dispatch: true,
        proposal: true,
        evidence: true,
        decision: true,
        agentAction: true,
      },
    });
    expect(s.trajectoryLearning?.recent[0]?.coverage).not.toHaveProperty('skillUse');
    expect(s.judgeTraceSource).toMatchObject({ sourceState: 'missing', complete: true });
    expect(s.trajectoryLearning?.traces).toMatchObject({
      state: 'available',
      records: [expect.objectContaining({ sourceState: 'complete' })],
    });
    expect(s.learningMetrics?.trajectoryLearning).toMatchObject({
      state: 'available',
      reasons: [],
      withheldMetrics: [],
    });
    expect(s.learningMetrics?.trajectoryLearning?.sources)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ source: 'judge-traces' })]));
    expect(JSON.stringify(s.trajectoryLearning)).not.toContain(repo);
    expect(JSON.stringify(s.trajectoryLearning)).not.toContain(itemId);
    expect(JSON.stringify(s.trajectoryLearning)).not.toContain(proposal.id);
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('Attempt coverage:');
    expect(formatted).toContain('attempts:  1 in 24h');
    expect(formatted).toContain('learning:  diagnostic 1/1 (100%), no-proposal 0, policy-suppressed 0, cancelled 0');
    expect(formatted).toContain('joins:     actions 1 (100%), worked 1 (100%), decisions 1 (100%), evidence 1 (100%)');
    expect(formatted).toContain('metadata:  trajectory 1 (100%), route 1 (100%), run 1 (100%)');
    expect(formatted).toContain('policy:    version 1 (100%), current 1 (100%), epoch 1 (100%), current epoch 1 (100%)');
    expect(formatted).toContain('labels:    authoritative 0 (0%), current 0 (0%)');
    expect(formatted).toContain('Trajectory learning:');
    expect(formatted).toContain('Recent trajectory traces:');
    expect(formatted).toContain('trajectories: 1 observed in 24h');
    expect(formatted).toContain('eligibility:  1 learning-eligible, 0 incomplete, 0 degraded');
    expect(formatted).toContain(
      'outcomes:     merged 0, pending 1, no-proposal 0, cancelled 0, failed 0',
    );
    expect(formatted).toContain('spine:        dispatch->decision 1 (100%), dispatch->evidence 1 (100%), dispatch->merge 0 (0%)');
    expect(formatted).toContain('coverage:     dispatch 1 (100%), proposal 1 (100%), evidence 1 (100%), decision 1 (100%)');
    expect(formatted).toContain('skill observations:');
    expect(formatted).not.toContain('skill shadow:');
  });

  it('prints degraded trajectory traces as withheld dispatch history, never an empty trace list', () => {
    const formatted = formatFleetStatus({
      generatedAt: '2026-07-21T12:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      trajectoryLearning: {
        version: 1,
        windowHours: 24,
        trajectories: 2,
        population: { observed: 2, learningEligible: 0, incomplete: 1, degraded: 1 },
        terminalOutcomes: { merged: 0, rejected: 0, handoff: 0, pending: 0, 'no-proposal': 0, failed: 0, unknown: 0 },
        realizedOutcomes: { 'followed-up': 0, reverted: 0, regressed: 0 },
        coverage: {
          dispatch: { count: 0, rate: 0 },
          proposal: { count: 0, rate: 0 },
          evidence: { count: 0, rate: 0 },
          decision: { count: 0, rate: 0 },
          agentAction: { count: 0, rate: 0 },
        },
        routeSpine: {
          dispatchToDecision: { count: 0, rate: 0 },
          dispatchToEvidence: { count: 0, rate: 0 },
          dispatchToMerge: { count: 0, rate: 0 },
        },
        skillObservation: { eventState: 'none', sampleState: 'none' },
        traces: { state: 'degraded', records: [] },
        gaps: [],
        recent: [],
      },
      killed: false,
    } as any);
    expect(formatted).toContain('trajectories: 2 observed in 24h');
    expect(formatted).toContain('eligibility:  0 learning-eligible, 1 incomplete, 1 degraded');
    expect(formatted).toContain('Recent trajectory traces: degraded (partial dispatch history withheld)');
    expect(formatted).not.toContain('Recent trajectory traces: none');
  });

  it('keeps legacy V1 trajectory snapshots renderable as fully observed and eligible', () => {
    const formatted = formatFleetStatus({
      generatedAt: '2026-07-21T12:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      trajectoryLearning: {
        version: 1,
        windowHours: 24,
        trajectories: 3,
        terminalOutcomes: { merged: 1, rejected: 0, handoff: 0, pending: 2, 'no-proposal': 0, failed: 0, unknown: 0 },
        coverage: {},
        routeSpine: {},
        skillObservation: { eventState: 'none', sampleState: 'none' },
        traces: { state: 'available', records: [] },
        gaps: [],
        recent: [],
      },
      killed: false,
    } as any);

    expect(formatted).toContain('trajectories: 3 observed in 24h');
    expect(formatted).toContain('eligibility:  3 learning-eligible, 0 incomplete, 0 degraded');
  });

  it('keeps weak causal attempt coverage visible without steering next actions', async () => {
    const now = settledLearningTimestamp();
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo-causal');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], now);
    recordDispatchProduction([
      {
        schemaVersion: 1,
        ts: now,
        machineId: 'm49',
        itemId: 'item-causal-a',
        source: 'goal',
        repo,
        title: 'Causal coverage A',
        backend: 'local-coder',
        tier: 'mid',
        model: 'qwen',
        assignedBy: 'daemon',
        routeReason: 'local route missing snapshot',
        outcome: 'empty-diff',
        proposalCreated: false,
        runId: 'run-causal-a',
        trajectoryId: 'traj-causal-a',
        spentUsd: 0,
        reason: 'engine completed without file changes',
        basis: 'unknown',
      },
      {
        schemaVersion: 1,
        ts: now,
        machineId: 'm49',
        itemId: 'item-causal-b',
        source: 'goal',
        repo,
        title: 'Causal coverage B',
        backend: 'local-coder',
        tier: 'mid',
        model: 'qwen',
        assignedBy: 'daemon',
        routeReason: 'local route missing snapshot',
        outcome: 'empty-diff',
        proposalCreated: false,
        runId: 'run-causal-b',
        trajectoryId: 'traj-causal-b',
        spentUsd: 0,
        reason: 'engine completed without file changes',
        basis: 'unknown',
      },
      {
        schemaVersion: 1,
        ts: now,
        machineId: 'm49',
        itemId: 'item-causal-c',
        source: 'goal',
        repo,
        title: 'Causal coverage C',
        backend: 'local-coder',
        tier: 'mid',
        model: 'qwen',
        assignedBy: 'daemon',
        routeReason: 'local route missing snapshot',
        outcome: 'empty-diff',
        proposalCreated: false,
        runId: 'run-causal-c',
        trajectoryId: 'traj-causal-c',
        spentUsd: 0,
        reason: 'engine completed without file changes',
        basis: 'unknown',
      },
    ]);

    const s = await buildFleetStatus(baseConfig());
    expect(s.attemptCoverage?.causalWeak).toMatchObject({
      weak: true,
      reasons: expect.arrayContaining([
        expect.objectContaining({ kind: 'routeSnapshot', count: 0, rate: 0 }),
      ]),
    });
    expect(s.attemptCoverage?.causalGapDiagnostics).toMatchObject({
      blockedCurrentLabels: 3,
      causes: expect.arrayContaining([
        expect.objectContaining({ cause: 'missing-route-snapshot', count: 3 }),
      ]),
      byLearningSource: [expect.objectContaining({ key: 'daemon-dispatch', count: 3 })],
      byLabelBasis: [expect.objectContaining({ key: 'dispatch-outcome', count: 3 })],
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-attempt-causal-coverage');
    expect(s.missionBrief?.action?.id).not.toBe('inspect-attempt-causal-coverage');
    expect(s.missionBrief?.directive).not.toBe('Inspect causal learning coverage');
  });

  it('does not report healthy context efficiency when genome health is unavailable', () => {
    const now = new Date().toISOString();
    const status = buildContextEfficiencyStatus(
      {
        workspace: {
          generatedAt: now,
          windowHours: 24,
          eventCount: 2,
          latestAt: now,
          activeMachines: ['m49'],
          spendUsd: 0,
          proposalEvents: 0,
          noProposalEvents: 0,
          repoEventCount: 2,
          repoDistinctCount: 1,
          topRepoCount: 2,
          attention: [],
          byAction: [{ key: 'reflection', count: 1 }],
          byOutcome: [],
          byRepo: [{ key: '/repo/a', count: 2 }],
          byBackend: [],
          entropy: { action: 0, outcome: 0, repo: 0 },
          recentActions: [],
        },
      },
      undefined,
      now,
      24 * 60 * 60 * 1000,
    );

    expect(status.posture).toBe('watch');
    expect(status.signals.retrievalPosture).toBe('unknown');
    expect(status.risks).toEqual([
      expect.objectContaining({ id: 'memory-unavailable', severity: 'medium' }),
    ]);
  });

  it('keeps degraded context efficiency visible without steering actions or persistent commands', async () => {
    const now = new Date().toISOString();
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo-a');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeRunningDaemon(harness.getTmpHome(), [], now);
    recordAgentAction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'no-proposal',
      action: 'daemon:dispatch',
      summary: 'local-coder empty-diff for Improve context',
      repo,
      itemId: 'item-a',
      source: 'todo',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      reason: 'agent returned no diff',
    });

    const s = await buildFleetStatus(baseConfig());

    expect(s.contextEfficiency).toMatchObject({
      posture: 'strained',
      risks: [
        expect.objectContaining({ id: 'memory-empty', severity: 'high' }),
        expect.objectContaining({ id: 'reflection-missing', severity: 'low' }),
      ],
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('improve-context-efficiency');
    expect(s.nextActions?.flatMap((action) => action.commands ?? []).map((command) => command.argv.join(' ')))
      .not.toContain('ashlr reflect playbooks --persist');
    expect(s.missionBrief?.action?.id).not.toBe('improve-context-efficiency');
    expect(s.missionBrief?.directive).not.toBe('Run context reflection');
  });

  it('keeps generated-reslice context diagnostics display-only', async () => {
    const now = new Date().toISOString();
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo-a');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeFileSync(
      join(ashlrDir, 'self-heal-queue.json'),
      JSON.stringify([
        {
          id: 'repo:proposal-repair-nodiff:123456789abc',
          repo,
          source: 'self',
          title: 'Reslice no-diff dispatch for repo item repo:goal:one',
          detail:
            'Diagnostic reslice: a dispatch completed without file changes.\n' +
            'Original work item: repo:goal:one\n' +
            'Dispatch outcome: empty-diff\n' +
            'Action: reslice the work into a smaller concrete edit.',
          value: 5,
          effort: 1,
          score: 5,
          tags: ['self-heal', 'proposal-repair', 'diagnostic-reslice', 'dispatch-no-diff-reslice'],
          ts: now,
        },
      ]),
      'utf8',
    );
    recordAgentAction({
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      actor: 'daemon',
      kind: 'dispatch',
      outcome: 'no-proposal',
      action: 'daemon:dispatch',
      summary: 'local-coder empty-diff for Improve context',
      repo,
      itemId: 'item-a',
      source: 'todo',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      reason: 'agent returned no diff',
    });

    const s = await buildFleetStatus(baseConfig());
    expect(s.queue.generatedWork).toMatchObject({
      diagnosticReslices: 1,
      proposalRepair: 1,
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('improve-context-efficiency');
    expect(s.nextActions?.flatMap((action) => action.commands ?? []).map((command) => command.argv.join(' ')))
      .not.toContain('ashlr reflect playbooks --persist');
  });

  it('keeps low-yield tick counters out of mission selection', async () => {
    const now = new Date().toISOString();
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo-a');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeRunningDaemon(harness.getTmpHome(), [
      {
        ts: now,
        itemsConsidered: 3,
        proposalsCreated: 0,
        backend: 'local-coder',
        tier: 'mid',
        model: 'qwen',
        reason: 'engine completed without file changes',
        spentUsd: 0,
        proposalProduction: {
          selected: 3,
          claimed: 3,
          dispatched: 3,
          skipped: 0,
          errors: 0,
          proposalsCreated: 0,
          noProposalDispatches: 3,
          reasons: [
            { reason: 'empty-diff: engine completed without file changes', count: 3 },
          ],
        },
        dispatches: [
          {
            itemId: 'item-a',
            title: 'Improve context A',
            repo,
            source: 'todo',
            backend: 'local-coder',
            tier: 'mid',
            model: 'qwen',
            assignedBy: 'router',
            reason: 'engine completed without file changes',
            dispatched: true,
            spentUsd: 0,
            production: { outcome: 'empty-diff', reason: 'engine completed without file changes' },
          },
          {
            itemId: 'item-b',
            title: 'Improve context B',
            repo,
            source: 'todo',
            backend: 'local-coder',
            tier: 'mid',
            model: 'qwen',
            assignedBy: 'router',
            reason: 'engine completed without file changes',
            dispatched: true,
            spentUsd: 0,
            production: { outcome: 'empty-diff', reason: 'engine completed without file changes' },
          },
          {
            itemId: 'item-c',
            title: 'Improve context C',
            repo,
            source: 'todo',
            backend: 'local-coder',
            tier: 'mid',
            model: 'qwen',
            assignedBy: 'router',
            reason: 'engine completed without file changes',
            dispatched: true,
            spentUsd: 0,
            production: { outcome: 'empty-diff', reason: 'engine completed without file changes' },
          },
        ],
      },
    ], now);

    const s = await buildFleetStatus(baseConfig());
    expect(s.contextEfficiency?.risks.map((risk) => risk.id)).toContain('proposal-yield-low');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('improve-context-efficiency');
    expect(s.nextActions?.map((action) => action.id)).not.toContain('inspect-proposal-production');
    expect(s.nextActions?.flatMap((action) => action.commands ?? []).map((command) => command.argv.join(' ')))
      .not.toContain('ashlr reflect playbooks --persist');
    expect(s.missionBrief?.action?.id).not.toBe('improve-context-efficiency');
    expect(s.missionBrief?.directive).not.toBe('Run context reflection');
  });

  it('keeps malformed owner-writable agent actions observational and outside action authority', async () => {
    const now = new Date().toISOString();
    writeRunningDaemon(harness.getTmpHome(), [], now);
    const baseline = await buildFleetStatus(baseConfig());

    const dir = agentActionsDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${now.slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const malformed = await buildFleetStatus(baseConfig());
    const source = malformed.autonomousShipReadiness?.evidenceMatrix?.sources
      .find((candidate) => candidate.id === 'agent-actions');

    expect(malformed.workspace?.sourceQuality).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      invalidRows: 1,
    });
    expect(malformed.contextEfficiency).toBeDefined();
    expect(source).toMatchObject({
      evidenceRole: 'learning',
      eligibility: 'observational',
      status: 'degraded',
      sourceQuality: { badge: 'degraded-source' },
    });
    expect(actionAuthorityProjection(malformed)).toEqual(actionAuthorityProjection(baseline));
  });

  it('keeps malformed owner-writable dispatch production observational and outside action authority', async () => {
    const now = new Date().toISOString();
    writeRunningDaemon(harness.getTmpHome(), [], now);
    const baseline = await buildFleetStatus(baseConfig());

    const dir = join(process.env.ASHLR_HOME!, 'dispatch-production');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${now.slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const malformed = await buildFleetStatus(baseConfig());
    const source = malformed.autonomousShipReadiness?.evidenceMatrix?.sources
      .find((candidate) => candidate.id === 'dispatch-production');

    expect(malformed.dispatchProductionSource).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      invalidRows: 1,
    });
    expect(malformed.dispatchProduction).toBeUndefined();
    expect(malformed.learningMetrics).toMatchObject({
      state: 'withheld',
      reason: 'dispatch-source-degraded',
    });
    expect(malformed.proposalFunnel).toMatchObject({
      state: 'withheld',
      diagnosticHint: 'repair-telemetry-source',
    });
    expect(source).toMatchObject({
      evidenceRole: 'analytics',
      eligibility: 'observational',
      status: 'degraded',
      sourceQuality: { badge: 'degraded-source' },
    });
    expect(actionAuthorityProjection(malformed)).toEqual(actionAuthorityProjection(baseline));
  });

  it('keeps malformed owner-writable judge traces observational across operational authority', async () => {
    const now = new Date().toISOString();
    const repo = join(harness.getTmpHome(), 'repo-judge-observation');
    const item = makeBacklogItem(repo, 'repo:goal:judge-observation', 'Judge observation', 8);
    const cfg = withFoundry({
      allowedBackends: ['builtin'],
      intelligence: { anomalyK: 4, minFrontierSuccessRate: 0.5 },
    });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [item], now);
    recordOutcome(item.id, 'empty', now);

    const baseline = await buildFleetStatus(cfg);
    const baselineAuthority = await operationalAuthorityProjection(baseline, cfg, item);

    const dir = join(process.env.ASHLR_HOME!, 'judge-traces');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${now.slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const malformed = await buildFleetStatus(cfg);
    const source = malformed.autonomousShipReadiness?.evidenceMatrix?.sources
      .find((candidate) => candidate.id === 'judge-traces');

    expect(malformed.judgeTraceSource).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      invalidRows: 1,
    });
    expect(source).toMatchObject({
      evidenceRole: 'learning',
      eligibility: 'observational',
      status: 'degraded',
      sourceQuality: { badge: 'degraded-source' },
    });
    expect(await operationalAuthorityProjection(malformed, cfg, item)).toEqual(baselineAuthority);
  });

  it('keeps malformed enabled Best-of-N telemetry observational across operational authority', async () => {
    const now = new Date().toISOString();
    const repo = join(harness.getTmpHome(), 'repo-best-of-n-observation');
    const item = makeBacklogItem(repo, 'repo:goal:best-of-n-observation', 'Best-of-N observation', 8);
    const cfg = withFoundry({
      allowedBackends: ['builtin'],
      bestOfN: 2,
      intelligence: { anomalyK: 4, minFrontierSuccessRate: 0.5 },
    });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [item], now);
    recordOutcome(item.id, 'empty', now);

    const baseline = await buildFleetStatus(cfg);
    const baselineAuthority = await operationalAuthorityProjection(baseline, cfg, item);

    const dir = join(process.env.ASHLR_HOME!, 'best-of-n');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${now.slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const malformed = await buildFleetStatus(cfg);
    const source = malformed.autonomousShipReadiness?.evidenceMatrix?.sources
      .find((candidate) => candidate.id === 'best-of-n');

    expect(malformed.bestOfNSource).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      invalidRows: 1,
    });
    expect(source).toMatchObject({
      evidenceRole: 'learning',
      eligibility: 'observational',
      status: 'degraded',
      sourceQuality: { badge: 'degraded-source' },
    });
    expect(await operationalAuthorityProjection(malformed, cfg, item)).toEqual(baselineAuthority);
  });

  it('promotes poor durable dispatch yield into next actions', async () => {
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
        items: [
          {
            id: 'repo:goal:yield',
            repo,
            source: 'goal',
            title: 'Improve low-yield dispatch',
            detail: 'Investigate repeated no-proposal outcomes.',
            value: 5,
            effort: 1,
            score: 5,
            tags: ['yield'],
            ts: new Date().toISOString(),
          },
        ],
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
      backend: 'nim',
      tier: 'mid',
      model: 'meta/llama-3.1-70b-instruct',
      assignedBy: 'daemon',
      routeReason: 'nim-mid bulk',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'agent returned no diff',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'item-b', outcome: 'gate-blocked', reason: 'completeness gate blocked proposal' },
      { ...baseEvent, itemId: 'item-c', outcome: 'engine-failed', reason: 'engine exited without diff' },
    ]);

    const cfg = withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
      allowedBackends: ['builtin', 'nim', 'kimi'],
      resourceOverrides: {
        nim: { availability: 'open', reason: 'nim test open' },
        kimi: { availability: 'open', reason: 'kimi test open' },
      },
    });
    const s = await withTemporaryEnv(
      {
        NVIDIA_NIM_API_KEY: 'test-nim-key',
        MOONSHOT_API_KEY: 'test-kimi-key',
      },
      () => buildFleetStatus(cfg),
    );

    expect(s.dispatchProduction).toMatchObject({
      attempts: 3,
      proposalsCreated: 0,
      diagnosticAttempts: 3,
      diagnosticNoProposal: 2,
      proposalRate: 0,
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      action: 'route-same-tier-alternative',
      sameTierOnly: true,
      diagnosticAttempts: 3,
      proposalsCreated: 0,
      policyDisabled: 0,
      primaryCandidate: {
        scope: 'backend-source',
        backend: 'nim',
        source: 'goal',
        diagnosticAttempts: 3,
        proposalsCreated: 0,
        noProposal: 2,
        verdict: 'actionable',
        action: 'route-same-tier-alternative',
        sameTierOnly: true,
        topReason: 'empty-diff',
      },
    });
    expect(s.dispatchYieldDiagnostics?.recommendation).toContain('same-tier alternatives only');
    expect(s.dispatchYieldDiagnostics?.recommendation).toContain('avoid tier escalation');
    const actionIds = s.nextActions?.map((action) => action.id) ?? [];
    expect(actionIds).not.toContain('inspect-dispatch-yield');
    expect(actionIds[0]).toBe('build-backlog');
    expect(s.autonomousShipReadiness).toMatchObject({
      verdict: 'degraded',
      topBlocker: {
        id: 'proposal-production-needed',
        source: 'queue',
      },
      primaryAction: {
        id: 'build-backlog',
      },
    });
    expect(s.missionBrief).toMatchObject({
      blocker: {
        id: 'proposal-production-needed',
      },
      action: {
        id: 'build-backlog',
      },
    });

    const formatted = formatFleetStatus(s);
    expect(formatted).not.toContain('[medium] Inspect dispatch yield [nim]');
    expect(formatted).toContain('diagnosis: actionable · nim/goal 0/3 0% · same-tier reroute');
    expect(formatted).toContain('shape:     no-diff 1, gate/capture 1, repairs 0, policy-off 0');
  });

  it('does not recommend same-tier reroute when no open installed alternative is available', async () => {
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
        items: [makeBacklogItem(repo, 'repo:goal:no-alt', 'Improve no-alt yield', 5)],
      }),
      'utf8',
    );
    const now = new Date().toISOString();
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-no-alt-a',
      source: 'goal',
      repo,
      title: 'Improve no-alt yield',
      backend: 'nim',
      tier: 'mid',
      model: 'meta/llama-3.1-70b-instruct',
      assignedBy: 'daemon',
      routeReason: 'nim-mid bulk',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'agent returned no diff',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'item-no-alt-b' },
      { ...baseEvent, itemId: 'item-no-alt-c' },
    ]);

    const cfg = withFoundry({
      allowedBackends: ['builtin', 'nim', 'kimi'],
      resourceOverrides: {
        nim: { availability: 'open', reason: 'nim test open' },
        kimi: { availability: 'throttled', reason: 'kimi test throttled' },
      },
    });
    const s = await withTemporaryEnv(
      {
        NVIDIA_NIM_API_KEY: 'test-nim-key',
        MOONSHOT_API_KEY: 'test-kimi-key',
      },
      () => buildFleetStatus(cfg),
    );

    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      action: 'tighten-context-or-reslice',
      actionReason: 'no open installed same-tier alternative is available',
      primaryCandidate: {
        scope: 'backend-source',
        backend: 'nim',
        source: 'goal',
        diagnosticAttempts: 3,
        proposalsCreated: 0,
        verdict: 'actionable',
        action: 'tighten-context-or-reslice',
        actionReason: 'no open installed same-tier alternative is available',
      },
    });
    expect(s.dispatchYieldDiagnostics?.recommendation)
      .toContain('no open installed same-tier alternative is available');
    const action = s.nextActions?.find((candidate) => candidate.id === 'inspect-dispatch-yield');
    expect(action).toBeUndefined();
    expect(formatFleetStatus(s)).toContain('diagnosis: actionable · nim/goal 0/3 0% · tighten context/reslice');
  });

  it('promotes eligible capture repairs ahead of dispatch-yield inspection', async () => {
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
        items: [
          makeTrustedCaptureRepairItem(repo),
        ],
      }),
      'utf8',
    );
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-capture-repair-a',
      source: 'self',
      repo,
      title: 'Repair capture failure',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local-coder bulk',
      outcome: 'gate-blocked',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'tests: still failing after 2 attempt(s)',
      diffFiles: 1,
      diffLines: 12,
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'item-capture-repair-b' },
      { ...baseEvent, itemId: 'item-capture-repair-c' },
      {
        ...baseEvent,
        itemId: 'repo:proposal-repair-capture:abcdef123456',
        title: 'Repair dispatch capture failure for repo item repo:self:gate',
        backend: 'codex',
        tier: 'frontier',
        model: 'gpt-5.5',
        outcome: 'proposal-created',
        proposalCreated: true,
        proposalId: 'prop-capture-repair',
        reason: 'proposal filed',
      },
    ]);

    const s = await buildFleetStatus(withRoutableMid());
    const actionIds = s.nextActions?.map((candidate) => candidate.id) ?? [];
    const repairAction = s.nextActions?.find((candidate) => candidate.id === 'process-capture-repairs');
    const yieldAction = s.nextActions?.find((candidate) => candidate.id === 'inspect-dispatch-yield');

    expect(s.queue.generatedWork).toMatchObject({
      captureRepairs: 1,
      diagnosticReslices: 0,
      proposalRepair: 1,
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      action: 'tighten-context-or-reslice',
      primaryCandidate: {
        backend: 'local-coder',
        source: 'self',
      },
    });
    expect(actionIds[0]).toBe('build-backlog');
    expect(actionIds).not.toContain('process-capture-repairs');
    expect(actionIds).not.toContain('inspect-dispatch-yield');
    expect(repairAction).toBeUndefined();
    expect(yieldAction).toBeUndefined();
    expect(s.autonomousShipReadiness).toMatchObject({
      primaryAction: {
        id: 'build-backlog',
      },
    });
    expect(s.missionBrief).toMatchObject({
      action: {
        id: 'build-backlog',
      },
    });
    const formatted = formatFleetStatus(s);
    expect(formatted).not.toContain('[high] Monitor capture repairs');
  });

  it('treats healthy generated repair conversion as active recovery', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeTrustedCaptureRepairItem(
        repo,
        'repo:proposal-repair-capture:fedcba987654',
        9,
      ),
    ], now);
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'local-fail-a',
      source: 'self',
      repo,
      title: 'Local no-diff sample',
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
    const generatedRepairEvents: DispatchProductionEvent[] = Array.from({ length: 5 }, (_, index) => ({
      ...baseEvent,
      itemId: `repo:proposal-repair-capture:abc123def45${index}`,
      title: `Repair dispatch capture failure for repo item repo:self:active-${index}`,
      backend: 'codex',
      tier: 'frontier',
      model: 'gpt-5.5',
      outcome: index === 4 ? 'empty-diff' : 'proposal-created',
      proposalCreated: index !== 4,
      proposalId: index === 4 ? undefined : `prop-repair-${index}`,
      reason: index === 4 ? 'engine "codex" completed without file changes' : 'proposal filed',
    }));
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'local-fail-b' },
      { ...baseEvent, itemId: 'local-fail-c' },
      { ...baseEvent, itemId: 'local-fail-d' },
      ...generatedRepairEvents,
    ]);

    const s = await buildFleetStatus(withRoutableMid({ autoMerge: { enabled: true, trustBasis: 'verification' } }));
    const actionIds = s.nextActions?.map((action) => action.id) ?? [];

    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      primaryCandidate: {
        backend: 'local-coder',
        source: 'self',
        proposalsCreated: 0,
        diagnosticAttempts: 4,
      },
      generatedRepairAttempts: {
        attempts: 5,
        proposalsCreated: 4,
        noProposal: 1,
        proposalRate: 0.8,
        captureRepairs: 5,
      },
    });
    expect(s.autonomousShipReadiness?.topBlocker).toMatchObject({
      id: 'proposal-production-needed',
      severity: 'medium',
    });
    expect(s.autonomousShipReadiness?.topBlocker?.id).not.toBe('dispatch-yield-actionable');
    expect(actionIds[0]).toBe('build-backlog');
    expect(actionIds).not.toContain('process-capture-repairs');
    expect(actionIds).not.toContain('inspect-dispatch-yield');
    expect(s.missionBrief).toMatchObject({
      blocker: { id: 'proposal-production-needed' },
      action: { id: 'build-backlog' },
    });
  });

  it('does not promote capture repairs when queued repairs are cooling', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    const repair = makeTrustedCaptureRepairItem(
      repo,
      'repo:proposal-repair-capture:c0011a123456',
      9,
    );
    const fresh = makeBacklogItem(repo, 'repo:goal:fresh-generic', 'Fresh generic work', 2, 'goal');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair, fresh], now);
    recordOutcome(generatedRepairCooldownKey(repair), 'empty', now);
    const baseEvent: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'item-cooling-capture-a',
      source: 'self',
      repo,
      title: 'Repair capture failure',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local-coder bulk',
      outcome: 'gate-blocked',
      proposalCreated: false,
      spentUsd: 0.001,
      reason: 'tests: still failing after 2 attempt(s)',
      diffFiles: 1,
      diffLines: 12,
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      baseEvent,
      { ...baseEvent, itemId: 'item-cooling-capture-b' },
      { ...baseEvent, itemId: 'item-cooling-capture-c' },
    ]);

    const s = await buildFleetStatus(baseConfig());
    const actionIds = s.nextActions?.map((action) => action.id) ?? [];

    expect(s.queue.generatedWork).toMatchObject({
      captureRepairs: 1,
      proposalRepair: 1,
    });
    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.cooldownItems).toBe(1);
    expect(s.queue.next?.[0]).toMatchObject({
      id: fresh.id,
      title: fresh.title,
    });
    expect(actionIds).not.toContain('process-capture-repairs');
    expect(actionIds).not.toContain('inspect-dispatch-yield');
    expect(actionIds[0]).toBe('build-backlog');
  });

  it('keeps full cooldown for trusted empty generated repairs despite healthy observations', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    const repair = makeTrustedDiagnosticResliceItem(repo, '444444444444', 9);
    const fresh = makeBacklogItem(repo, 'repo:goal:fresh-generic', 'Fresh generic work', 2, 'goal');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair, fresh], now);
    seedHealthyRepairRecoveryEvents(repo, now);
    const localFailure: DispatchProductionEvent = {
      schemaVersion: 1,
      ts: now,
      machineId: 'm49',
      itemId: 'local-empty-a',
      source: 'self',
      repo,
      title: 'Local no-diff sample',
      backend: 'local-coder',
      tier: 'mid',
      model: 'qwen',
      assignedBy: 'daemon',
      routeReason: 'local-coder bulk',
      outcome: 'empty-diff',
      proposalCreated: false,
      spentUsd: 0,
      reason: 'engine "local-coder" completed without file changes',
      basis: 'run-proposal-outcome',
    };
    recordDispatchProduction([
      localFailure,
      { ...localFailure, itemId: 'local-empty-b' },
      { ...localFailure, itemId: 'local-empty-c' },
    ]);
    recordOutcome(generatedRepairCooldownKey(repair), 'empty', new Date(Date.now() - 31 * 60 * 1000).toISOString());

    const s = await buildFleetStatus(withRoutableMid());

    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      primaryCandidate: {
        backend: 'local-coder',
        source: 'self',
      },
    });
    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.cooldownItems).toBe(1);
    expect(s.queue.next?.[0]).toMatchObject({
      id: fresh.id,
      title: fresh.title,
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('drain-diagnostic-reslices');
  });

  it('projects the same five-minute dispatch-blocked repair cooldown used by the daemon', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    const repair = makeTrustedDiagnosticResliceItem(repo, '454545454545', 9);
    const fresh = makeBacklogItem(repo, 'repo:goal:fresh-after-block', 'Fresh generic work', 2, 'goal');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair, fresh], now);
    recordOutcome(generatedRepairCooldownKey(repair), 'dispatch-blocked', new Date(Date.now() - 6 * 60 * 1000).toISOString());

    const s = await buildFleetStatus(withRoutableMid());

    expect(s.queue.cooldownItems).toBe(0);
    expect(s.queue.eligibleBacklogItems).toBe(2);
    expect(s.queue.next?.[0]).toMatchObject({ id: repair.id });
  });

  it('keeps judged generated repairs on the full cooldown even when recovery is healthy', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    const now = new Date().toISOString();
    const repair = makeTrustedDiagnosticResliceItem(repo, '555555555555', 9);
    const fresh = makeBacklogItem(repo, 'repo:goal:fresh-generic', 'Fresh generic work', 2, 'goal');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeRunningDaemon(harness.getTmpHome(), [], now);
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair, fresh], now);
    seedHealthyRepairRecoveryEvents(repo, now);
    recordOutcome(generatedRepairCooldownKey(repair), 'judged-decline', new Date(Date.now() - 31 * 60 * 1000).toISOString());

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.eligibleBacklogItems).toBe(1);
    expect(s.queue.cooldownItems).toBe(1);
    expect(s.queue.next?.[0]).toMatchObject({
      id: fresh.id,
      title: fresh.title,
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('drain-diagnostic-reslices');
  });

  it('promotes queued no-diff diagnostic reslices ahead of dispatch-yield inspection', async () => {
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
        items: [makeTrustedDiagnosticResliceItem(repo, '666666666666', 9)],
      }),
      'utf8',
    );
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

    const s = await buildFleetStatus(withRoutableMid());
    const actionIds = s.nextActions?.map((action) => action.id) ?? [];
    const drainAction = s.nextActions?.find((candidate) => candidate.id === 'drain-diagnostic-reslices');

    expect(s.queue.generatedWork).toMatchObject({
      diagnosticReslices: 1,
      proposalRepair: 1,
      captureRepairs: 0,
    });
    expect(s.dispatchYieldDiagnostics).toMatchObject({
      verdict: 'actionable',
      action: 'tighten-context-or-reslice',
      primaryCandidate: {
        backend: 'local-coder',
        source: 'goal',
        diagnosticAttempts: 3,
      },
    });
    expect(actionIds[0]).toBe('build-backlog');
    expect(actionIds).not.toContain('drain-diagnostic-reslices');
    expect(actionIds).not.toContain('inspect-dispatch-yield');
    expect(drainAction).toBeUndefined();
    expect(s.autonomousShipReadiness).toMatchObject({
      primaryAction: {
        id: 'build-backlog',
      },
    });
    expect(s.missionBrief).toMatchObject({
      action: {
        id: 'build-backlog',
      },
    });
    const formatted = formatFleetStatus(s);
    expect(formatted).toContain('diagnosis: actionable');
    expect(formatted).not.toContain('[high] Monitor diagnostic auto-drain');
    expect(formatted).not.toContain('cmd: Drain diagnostic reslices: ashlr daemon start --once --drain diagnostic-reslices --limit 3');

    writeRunningDaemon(harness.getTmpHome(), [
      {
        ts: now,
        itemsConsidered: 0,
        proposalsCreated: 0,
        spentUsd: 0,
        reason: 'ok',
        drain: {
          mode: 'diagnostic-reslices',
          available: 1,
          selected: 0,
          limit: 3,
          stalled: true,
        },
      },
    ], now);
    const stalledStatus = await buildFleetStatus(withRoutableMid());
    const stalledDrainAction = stalledStatus.nextActions?.find((candidate) => candidate.id === 'drain-diagnostic-reslices');
    expect(stalledStatus.queue.generatedWork).toMatchObject({
      diagnosticReslices: 1,
      diagnosticResliceDrainStalled: true,
    });
    expect(stalledStatus.queue.diagnosticResliceDrain).toMatchObject({
      mode: 'diagnostic-reslices',
      available: 1,
      selected: 0,
      limit: 3,
      stalled: true,
      proposalsCreated: 0,
      noProposalDispatches: 0,
    });
    expect(stalledDrainAction).toBeUndefined();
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

  it('dispatchesRecent reflects recorded quota uses', async () => {
    const backend: EngineId = 'claude';
    const cfg = withFoundry({ allowedBackends: [backend] });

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
    const evidenceDir = join(harness.getTmpHome(), '.ashlr', 'evidence');
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    for (let index = 0; index < 205; index++) {
      const id = `prop-corpus-${String(index).padStart(3, '0')}`;
      const pack = makeEvidencePack(id, `2026-07-02T00:${String(index % 60).padStart(2, '0')}:00.000Z`);
      writeFileSync(join(evidenceDir, `${id}.json`), `${JSON.stringify(pack, null, 2)}\n`, { mode: 0o600 });
    }

    const status = await buildFleetStatus(baseConfig());
    expect(status.autonomy).toMatchObject({
      evidencePacks: 205,
      authorityState: 'ready',
      protocols: { sealedV3: 0, legacy: 205 },
      sourceQuality: { sourceState: 'healthy', complete: true, filesRead: 205 },
    });
    expect(status.autonomy?.recent).toHaveLength(8);
  });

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
    const evidenceDir = join(harness.getTmpHome(), '.ashlr', 'evidence');
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(evidenceDir, 'corrupt.json'), '{not-json\n', { mode: 0o600 });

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

  it('keeps disabled auto-merge with pending proposals merge-blocked and inspection-only', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(
      harness.getTmpHome(),
      repo,
      [makeBacklogItem(repo, 'repo:goal:queued-behind-proposals', 'Queued behind pending proposals', 8)],
      new Date().toISOString(),
    );
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: {
        enabled: false,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    createSignedProposal(cfg, {
      title: 'Pending while auto-merge is intentionally disabled',
      diff: docsDiff('inspect only'),
      verifyResult: { passed: true, source: 'manual' },
    });

    const status = await buildFleetStatus(cfg);
    const inspection = status.nextActions?.find((action) => action.id === 'inspect-pending-proposals');

    expect(status.autonomyEffectiveness).toMatchObject({
      phase: 'merge-blocked',
      canAutoMergeNow: false,
      bottleneck: 'merge-gate',
      counts: { pendingProposals: 1, backlogItems: 1, eligibleBacklogItems: 1 },
    });
    expect(status.autonomyEffectiveness?.summary).toContain('auto-merge disabled');
    expect(inspection).toMatchObject({
      priority: 'high',
      commands: [
        { argv: ['ashlr', 'inbox', '--json'], safety: 'read-only' },
        { argv: ['ashlr', 'fleet', 'status', '--json'], safety: 'read-only' },
      ],
    });
    expect(status.nextActions?.map((action) => action.id)).not.toContain('enable-auto-merge');
    expect(status.autonomousShipReadiness).toMatchObject({
      topBlocker: { id: 'auto-merge-disabled' },
      primaryAction: { id: 'inspect-pending-proposals' },
    });
    expect(status.autonomousShipReadiness?.primaryAction?.id).not.toBe('build-backlog');
    expect(status.missionBrief?.action).toMatchObject({ id: 'inspect-pending-proposals' });
  });

  it('includes read-only auto-merge readiness for pending proposals', { timeout: process.platform === 'win32' ? 90_000 : 15_000 }, async () => {
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });

    createSignedProposal(cfg, {
      title: 'Ready docs change',
      diff: docsDiff('ready'),
      verifyResult: { passed: true, source: 'manual' },
    });
    createSignedProposal(cfg, {
      title: 'Needs verify docs change',
      diff: docsDiff('needs verify'),
    });
    createSignedProposal(cfg, {
      title: 'Failed verify docs change',
      diff: docsDiff('failed verify'),
      verifyResult: { passed: false, failed: ['npm test'], source: 'auto-merge-preflight' },
    });
    createProposal(
      {
        repo: resolve('/tmp/repo'),
        origin: 'agent',
        kind: 'patch',
        title: 'Unsigned docs change',
        summary: 'missing provenance',
        diff: docsDiff('unsigned'),
        engineModel: 'codex:gpt-5.5',
        engineTier: 'frontier',
      },
      cfg,
    );

    const s = await buildFleetStatus(cfg);

    expect(s.autoMergeReadiness).toMatchObject({
      enabled: true,
      trustBasis: 'verification',
      pending: 4,
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
      needsVerification: 1,
      knownVerificationFailed: 1,
      blocked: 2,
    });
    expect(s.autoMergeReadiness?.byReason).toMatchObject({
      'known verification failure: npm test': 1,
      'provenance check failed: missing diffHash': 1,
    });
    expect(s.autoMergeReadiness?.recentBlockers.map((b) => b.title)).toEqual([
      'Unsigned docs change',
      'Failed verify docs change',
    ]);
    expect(s.autonomyEffectiveness).toMatchObject({
      phase: 'control-blocked',
      canAutoMergeNow: false,
      bottleneck: 'control',
      counts: {
        pendingProposals: 4,
        preflightReady: 1,
        needsVerification: 1,
        blocked: 2,
      },
    });
    const actionIds = s.nextActions?.map((a) => a.id) ?? [];
    expect(actionIds).toContain('inspect-daemon-activation');
    expect(actionIds).not.toContain('start-daemon');
    expect(actionIds).not.toContain('drain-ready-auto-merges');
    expect(actionIds).not.toContain('verify-pending-proposals');
    expect(actionIds).not.toContain('repair-verification-failures');
  });

  it('does not present cheap verification preflight as merge-ready without judge authority', async () => {
    writeRunningDaemon(harness.getTmpHome());
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    createSignedProposal(cfg, {
      title: 'Ready docs change',
      diff: docsDiff('ready'),
      verifyResult: { passed: true, source: 'manual' },
    });

    const s = await buildFleetStatus(cfg);

    expect(s.autonomyEffectiveness).toMatchObject({
      phase: 'merge-blocked',
      canAutoMergeNow: false,
      bottleneck: 'merge-gate',
      counts: {
        pendingProposals: 1,
        preflightReady: 1,
        authorityReady: 0,
      },
    });
    expect(s.autoMergeReadiness).toMatchObject({
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
    });
    expect(s.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
  });

  it('marks autonomous ship readiness ready when fresh control, queue, and merge evidence agree', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    expect(writeDaemonActivity({
      instanceId: '123e4567-e89b-42d3-a456-426614174000',
      daemonStartedAt: '2026-07-03T00:00:00.000Z',
      phase: 'idle',
    })).toBe(true);
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    const proposal = createSignedProposal(cfg, {
      title: 'Ready docs change',
      diff: docsDiff('ready ship readiness'),
      verifyResult: { passed: true, source: 'manual' },
    });
    recordFrontierShipDecision(proposal);

    const s = await buildFleetStatus(cfg);
    const queueSource = s.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');

    expect(s.autonomousShipReadiness).toMatchObject({
      verdict: 'ready',
      confidence: 'high',
      topBlocker: null,
      freshness: { overall: 'fresh' },
      sourceSummary: {
        healthy: 7,
        degraded: 0,
        blocked: 0,
        unavailable: 0,
        unknown: 0,
      },
    });
    expect(queueSource?.sourceQuality).toMatchObject({
      badge: 'healthy-zero',
      empty: true,
      sourcePresent: true,
    });
    expect(s.queue.repos?.registry).toBeUndefined();
    expect(s.autonomousShipReadiness?.sourceQualitySummary?.['healthy-zero']).toBeGreaterThan(0);
    expect(s.autonomousShipReadiness?.sources.find((source) => source.id === 'lane-locks')).toMatchObject({
      status: 'healthy',
      sourceQuality: { badge: 'healthy-zero', empty: true },
    });
    expect(s.autonomousShipReadiness?.evidenceMatrix).toMatchObject({
      version: 1,
      state: 'cold-start',
      summary: {
        eligible: 1,
        'cold-start': 1,
        withheld: 0,
        observational: 4,
        'not-applicable': 2,
      },
    });
    expect(s.autonomousShipReadiness?.evidenceMatrix?.sources.map((source) => source.id)).toEqual([
      'autonomy-packs', 'decisions', 'judge-traces', 'agent-actions', 'dispatch-production', 'dispatch-manifests', 'best-of-n',
      'post-merge',
    ]);
    expect(s.autonomousShipReadiness?.primaryAction).toMatchObject({
      id: 'drain-ready-auto-merges',
    });
    const mergeDrainAction = s.nextActions?.find(
      (action) => action.id === 'drain-ready-auto-merges',
    );
    expect(mergeDrainAction?.commands).toEqual([
      expect.objectContaining({
        argv: ['ashlr', 'inbox', '--json'],
        safety: 'read-only',
      }),
      expect.objectContaining({
        argv: ['ashlr', 'fleet', 'status', '--json'],
        safety: 'read-only',
      }),
    ]);
    expect(s.nextActions?.flatMap((action) => action.commands ?? []).some((command) =>
      command.argv.join(' ') === 'ashlr daemon start --once'
    )).toBe(false);
    expect(s.missionBrief).toMatchObject({
      directive: 'Drain ready auto-merges',
      confidence: 'high',
      blocker: null,
      action: { id: 'drain-ready-auto-merges' },
      evidence: {
        readinessVerdict: 'ready',
        effectivenessPhase: 'merge-ready',
        preflightReady: 1,
      },
    });
  });

  it('blocks ship readiness when recent applied work lacks verification', { timeout: process.platform === 'win32' ? 90_000 : 15_000 }, async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification', maxRisk: 'low' },
    });
    const ready = createSignedProposal(cfg, {
      title: 'Ready docs change',
      diff: docsDiff('ready alongside unverified work'),
      verifyResult: { passed: true, source: 'manual' },
    });
    recordFrontierShipDecision(ready);
    const unverified = createProposal({
      repo,
      origin: 'agent',
      kind: 'patch',
      title: 'Applied without verification',
      summary: 'must remain visible to readiness',
      diff: docsDiff('unverified applied work'),
    }, cfg);
    setStatus(unverified.id, 'applied');

    const status = await buildFleetStatus(cfg);

    expect(status.laneLocks?.unverifiedApplied).toBe(1);
    expect(status.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      topBlocker: {
        id: 'unverified-applied-work',
        severity: 'high',
        source: 'lane-locks',
      },
    });
    expect(status.autonomousShipReadiness?.sources.find((source) => source.id === 'lane-locks')).toMatchObject({
      status: 'blocked',
      detail: '1 applied proposal(s) lack verification',
    });
  });

  it('fails fleet status closed when the enrollment registry is malformed', { timeout: process.platform === 'win32' ? 90_000 : 15_000 }, async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const cached = makeBacklogItem(repo, 'repo:goal:withheld', 'Withheld cached work');
    const queued: WorkItem = {
      ...makeBacklogItem(repo, 'repo:self:withheld', 'FAIL src/withheld.test.ts: expected true', 8, 'self'),
      detail: 'Self-heal: test is RED.\nFAIL src/withheld.test.ts: expected true to be false.',
      tags: ['self-heal', 'test'],
      ts: new Date().toISOString(),
    };
    writeFileSync(join(ashlrDir, 'enrollment.json'), '{', 'utf8');
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), repos: [repo], items: [cached] }),
      'utf8',
    );
    writeFileSync(join(ashlrDir, 'self-heal-queue.json'), JSON.stringify([queued]), 'utf8');
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
        maxRisk: 'low',
      },
    });
    const mergeReady = createSignedProposal(cfg, {
      title: 'Ready proposal withheld by enrollment authority',
      diff: docsDiff('withheld ready proposal'),
      verifyResult: { passed: true, source: 'manual' },
    });
    recordFrontierShipDecision(mergeReady);
    const awaitingHost = createSignedProposal(cfg, {
      title: 'Host handoff withheld by enrollment authority',
      diff: docsDiff('withheld host handoff'),
      verifyResult: { passed: true, source: 'manual' },
    });
    setStatus(awaitingHost.id, 'awaiting-host-merge');

    expect(loadQueuedAutonomyItemsDetailed()).toMatchObject({
      sourceState: 'complete',
      items: [expect.objectContaining({ id: queued.id })],
    });

    const status = await buildFleetStatus(cfg);
    const queueSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'queue');
    const laneSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'lane-locks');

    expect(status.queue.repos).toMatchObject({
      enrolled: 0,
      existing: 0,
      withBacklog: 0,
      silent: 0,
      registry: {
        state: 'degraded',
        reason: expect.any(String),
      },
    });
    expect(status.queue).toMatchObject({ backlogItems: 0, eligibleBacklogItems: 0 });
    expect(status.queue.next).toBeUndefined();
    expect(queueSource).toMatchObject({
      status: 'degraded',
      freshness: 'fresh',
      sourceQuality: {
        badge: 'degraded-source',
        empty: true,
        sourcePresent: true,
      },
    });
    expect(laneSource).toMatchObject({
      status: 'degraded',
      sourceQuality: { badge: 'degraded-source', sourcePresent: true },
    });
    expect(status.laneLocks?.sourceQuality?.sources.queue).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      reasons: ['queue-incomplete', 'queue-unavailable'],
    });
    expect(status.laneLocks?.sourceQuality?.sources.enrollment).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      reasons: ['enrollment-degraded'],
    });
    const laneCli = formatFleetStatus(status);
    expect(laneCli).toContain('observed active');
    expect(laneCli).toContain('observed stale');
    expect(laneCli).toContain('observed handoff');
    expect(laneCli).toContain('observed unverified');
    expect(status.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      topBlocker: {
        id: 'enrollment-registry-degraded',
        source: 'queue',
        severity: 'high',
      },
      primaryAction: { id: 'repair-enrollment-registry' },
    });
    expect(status.autonomyEffectiveness).toMatchObject({
      phase: 'control-blocked',
      canAutoMergeNow: false,
      bottleneck: 'control',
      counts: {
        pendingProposals: 1,
        awaitingHostMerge: 1,
        preflightReady: 0,
        authorityReady: 0,
      },
    });
    expect(status.autoMergeReadiness).toMatchObject({
      pending: 1,
      preflightReady: 0,
      authorityReady: 0,
      branchAuthorityReady: 0,
      remoteMainAuthorityReady: 0,
      authorityBlocked: 1,
      blocked: 1,
    });
    expect(status.nextActions).toEqual([
      expect.objectContaining({
        id: 'repair-enrollment-registry',
        commands: expect.arrayContaining([
          expect.objectContaining({
            argv: ['ashlr', 'enroll', 'list', '--json'],
            safety: 'read-only',
          }),
        ]),
      }),
    ]);
    expect(status.nextActions?.flatMap((action) => action.commands).every((command) =>
      command.safety === 'read-only'
    )).toBe(true);
    expect(status.nextActions?.map((action) => action.id)).not.toEqual(expect.arrayContaining([
      'start-daemon',
      'reconcile-host-prs',
      'drain-ready-auto-merges',
      'verify-pending-proposals',
      'build-backlog',
    ]));
    expect(status.missionBrief).toMatchObject({
      directive: 'Repair enrollment authority',
      blocker: { id: 'enrollment-registry-degraded' },
      action: { id: 'repair-enrollment-registry' },
      whyNow: expect.stringContaining('Enrollment authority could not be proven'),
    });
    expect(readFileSync(join(ashlrDir, 'enrollment.json'), 'utf8')).toBe('{');
  });

  it('fails ship readiness closed when verification authority evidence is degraded', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const cfg = withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification', maxRisk: 'low' },
    });
    createSignedProposal(cfg, {
      title: 'Ready despite unavailable decision cache',
      diff: docsDiff('evidence matrix'),
      verifyResult: { passed: true, source: 'manual' },
    });
    const decisions = join(process.env.ASHLR_HOME!, 'decisions');
    mkdirSync(decisions, { recursive: true, mode: 0o700 });
    writeFileSync(join(decisions, `${new Date().toISOString().slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const status = await buildFleetStatus(cfg);
    const decisionEvidence = status.autonomousShipReadiness?.evidenceMatrix?.sources
      .find((source) => source.id === 'decisions');
    const action = status.nextActions?.find((candidate) => candidate.id === 'inspect-learning-evidence');

    expect(status.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      topBlocker: { id: 'merge-authority-incomplete' },
      evidenceMatrix: {
        state: 'degraded',
        summary: { withheld: 1, observational: 4 },
      },
    });
    expect(status.autoMergeReadiness).toMatchObject({
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
      authorityByReason: {
        'decisions ledger source is degraded or incomplete': 1,
      },
    });
    expect(decisionEvidence).toMatchObject({
      category: 'evidence',
      evidenceRole: 'merge-gate',
      eligibility: 'withheld',
      applicability: 'required',
      actionSynthesis: 'observational-only',
      status: 'degraded',
      detail: expect.stringContaining('ashlr fleet evidence doctor decisions --json (read-only)'),
      evidenceQuality: { complete: false, invalidRows: 1 },
      sourceQuality: { badge: 'degraded-source' },
    });
    expect(action).toBeUndefined();
    expect(status.nextActions).not.toContainEqual(expect.objectContaining({ id: 'inspect-learning-evidence' }));
    expect(status.autonomousShipReadiness?.primaryAction).not.toMatchObject({ id: 'drain-ready-auto-merges' });
    expect(status.nextActions?.map((candidate) => candidate.id)).not.toContain('drain-ready-auto-merges');
  });

  it('preserves detached promotion evidence while a degraded unsigned decisions gate blocks merge authority', async () => {
    const repo = join(harness.getTmpHome(), 'combined-detached-learning-repo');
    const observedAt = new Date().toISOString();
    writeBacklogSnapshot(harness.getTmpHome(), repo, [], observedAt);
    writeRunningDaemon(harness.getTmpHome(), [], observedAt);
    const cfg = withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification', maxRisk: 'low' },
    });
    createSignedProposal(cfg, {
      title: 'Ready proposal blocked by degraded decision gate',
      diff: docsDiff('combined detached and learning evidence'),
      verifyResult: { passed: true, source: 'manual' },
    });
    const decisions = join(process.env.ASHLR_HOME!, 'decisions');
    mkdirSync(decisions, { recursive: true, mode: 0o700 });
    writeFileSync(join(decisions, `${observedAt.slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const base = await buildFleetStatus(cfg);
    const evidenceQuality = {
      sourceState: 'healthy' as const,
      sourcePresent: true,
      complete: true,
      stopReasons: [],
      filesRead: 1,
      bytesRead: 256,
      rowsScanned: 1,
      invalidRows: 0,
      unreadableFiles: 0,
    };
    const combined: FleetStatus = {
      ...base,
      detachedPostMergeVerificationSource: evidenceQuality,
      detachedPostMergeDenominatorSource: evidenceQuality,
      detachedPostMergeWorkTicketSource: evidenceQuality,
      detachedPostMergeVerificationReadiness: {
        version: 1,
        authority: 'observation-only',
        policyEligible: false,
        mergePermitted: false,
        rollbackPermitted: false,
        deployPermitted: false,
        state: 'conclusive',
        latestObservedAt: observedAt,
        passRate: 1,
        denominator: {
          candidateSetDigest: 'a'.repeat(64),
          eligibleCandidates: 1,
          observedCandidates: 1,
          conclusiveCandidates: 1,
          unobservedCandidates: 0,
          pass: 1,
          fail: 0,
          unknown: 0,
          queuedCandidates: 1,
        },
        summary: {
          cohorts: 1,
          denominatorCompleteCohorts: 1,
          conclusiveCompleteCohorts: 1,
          expectedMembers: 1,
          observedMembers: 1,
          pass: 1,
          fail: 0,
          unknown: 0,
        },
      },
    };
    combined.autoMergeCanaryPromotionReadiness = buildAutoMergeCanaryPromotionReadiness(
      combined,
      cfg,
      {
        sourceState: 'missing',
        sourcePresent: false,
        complete: true,
        status: 'inactive',
        active: false,
        state: null,
      } as Parameters<typeof buildAutoMergeCanaryPromotionReadiness>[2],
      Date.parse(observedAt),
    );

    expect(combined.detachedPostMergeVerificationReadiness).toMatchObject({
      authority: 'observation-only',
      policyEligible: false,
      state: 'conclusive',
      denominator: {
        eligibleCandidates: 1,
        observedCandidates: 1,
        conclusiveCandidates: 1,
        queuedCandidates: 1,
        pass: 1,
      },
    });
    expect(combined.detachedPostMergeWorkTicketSource).toMatchObject({
      sourceState: 'healthy', complete: true, rowsScanned: 1,
    });
    expect(combined.autoMergeCanaryPromotionReadiness?.blockers.map((blocker) => blocker.code))
      .not.toEqual(expect.arrayContaining([
        'post-merge-source-unhealthy',
        'post-merge-cohort-insufficient',
        'post-merge-adverse-observed',
      ]));
    expect(combined.routingLearningAuthority).toMatchObject({
      state: 'inactive', operationalSteering: false,
    });
    expect(combined.learningMetrics).toMatchObject({ state: 'withheld' });
    expect(combined.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      topBlocker: { id: 'merge-authority-incomplete' },
      evidenceMatrix: { state: 'degraded', summary: { withheld: 1 } },
    });
    expect(combined.autoMergeReadiness).toMatchObject({
      preflightReady: 1,
      authorityReady: 0,
      authorityBlocked: 1,
    });
    expect(combined.autonomousShipReadiness?.evidenceMatrix?.sources.find(
      (source) => source.id === 'decisions',
    )).toMatchObject({
      evidenceRole: 'merge-gate',
      applicability: 'required',
      eligibility: 'withheld',
      actionSynthesis: 'observational-only',
      status: 'degraded',
    });
    expect(combined.nextActions?.map((action) => action.id)).not.toContain('inspect-learning-evidence');
    expect(combined.nextActions?.map((action) => action.id)).not.toContain('drain-ready-auto-merges');
  });

  it('does not synthesize actions from observational decision evidence over backlog work', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(repo, { recursive: true });
    writeBacklogSnapshot(harness.getTmpHome(), repo, [makeBacklogItem(repo, 'repo:goal:evidence-order', 'Ship useful work', 5)], new Date().toISOString());
    writeRunningDaemon(harness.getTmpHome(), [], new Date().toISOString());
    const decisions = join(process.env.ASHLR_HOME!, 'decisions');
    mkdirSync(decisions, { recursive: true, mode: 0o700 });
    writeFileSync(join(decisions, `${new Date().toISOString().slice(0, 10)}.jsonl`), 'not-json\n', { mode: 0o600 });

    const status = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification', maxRisk: 'low' },
    }));
    expect(status.nextActions?.map((action) => action.id)).toContain('build-backlog');
    expect(status.nextActions?.map((action) => action.id)).not.toContain('inspect-learning-evidence');
    expect(status.autonomousShipReadiness?.primaryAction).toMatchObject({ id: 'build-backlog' });
    expect(status.missionBrief?.directive).toBe('Build the highest-value backlog proposal');
  });

  it('uses a live daemon heartbeat as fresh readiness evidence while a tick is in progress', async () => {
    await withFakeNow(new Date('2026-07-03T00:01:00.000Z'), async () => {
      writeRunningDaemon(harness.getTmpHome(), [], '2026-07-02T23:55:00.000Z');
      writeDaemonLock(harness.getTmpHome(), '2026-07-03T00:01:00.000Z');
      expect(writeDaemonActivity({
        instanceId: '123e4567-e89b-42d3-a456-426614174001',
        daemonStartedAt: '2026-07-03T00:00:00.000Z',
        phase: 'tick',
      })).toBe(true);

      const s = await buildFleetStatus(baseConfig());
      const daemonSource = s.autonomousShipReadiness?.sources.find((source) => source.id === 'daemon');

      expect(s.daemon).toMatchObject({
        running: true,
        startedAt: '2026-07-03T00:00:00.000Z',
        lastTickAt: '2026-07-02T23:55:00.000Z',
        lockHeartbeatAt: '2026-07-03T00:01:00.000Z',
        tickInProgress: true,
        activity: {
          sourceState: 'healthy',
          phase: 'tick',
          ownerMatches: true,
        },
      });
      expect(daemonSource).toMatchObject({
        status: 'healthy',
        freshness: 'fresh',
        observedAt: '2026-07-03T00:01:00.000Z',
        detail: 'daemon running; last tick 2026-07-02T23:55:00.000Z',
        sourceQuality: {
          badge: 'healthy-source',
          sourcePresent: true,
        },
      });
    });
  });

  it('does not infer tick progress or change readiness from missing activity evidence', async () => {
    await withFakeNow(new Date('2026-07-03T00:01:00.000Z'), async () => {
      writeRunningDaemon(harness.getTmpHome(), [], '2026-07-02T23:55:00.000Z');
      writeDaemonLock(harness.getTmpHome(), '2026-07-03T00:01:00.000Z');

      const status = await buildFleetStatus(baseConfig());
      const daemonSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'daemon');

      expect(status.daemon.tickInProgress).toBeUndefined();
      expect(status.daemon.activity).toMatchObject({
        sourceState: 'missing',
        phase: null,
        ownerMatches: false,
      });
      expect(daemonSource).toMatchObject({
        status: 'healthy',
        freshness: 'fresh',
        detail: 'daemon running; last tick 2026-07-02T23:55:00.000Z',
        sourceQuality: { badge: 'healthy-source', sourcePresent: true },
      });
    });
  });

  it('keeps forged owner activity outside readiness, actions, and learning authority', async () => {
    await withFakeNow(new Date('2026-07-03T00:01:00.000Z'), async () => {
      writeRunningDaemon(harness.getTmpHome(), [], '2026-07-02T23:55:00.000Z');
      writeDaemonLock(harness.getTmpHome(), '2026-07-03T00:01:00.000Z');
      const baseline = await buildFleetStatus(baseConfig());

      expect(writeDaemonActivity({
        instanceId: '123e4567-e89b-42d3-a456-426614174003',
        daemonStartedAt: '2026-07-02T00:00:00.000Z',
        phase: 'tick',
      })).toBe(true);
      const forged = await buildFleetStatus(baseConfig());

      expect(forged.daemon.activity).toMatchObject({ sourceState: 'healthy', ownerMatches: false });
      expect(forged.daemon.tickInProgress).toBeUndefined();
      const readinessAuthority = (value: FleetStatus) => ({
        verdict: value.autonomousShipReadiness?.verdict,
        confidence: value.autonomousShipReadiness?.confidence,
        topBlocker: value.autonomousShipReadiness?.topBlocker,
        primaryAction: value.autonomousShipReadiness?.primaryAction,
        daemonSource: value.autonomousShipReadiness?.sources.find((source) => source.id === 'daemon'),
      });
      expect(readinessAuthority(forged)).toEqual(readinessAuthority(baseline));
      expect(forged.missionBrief).toEqual(baseline.missionBrief);
      expect(forged.nextActions).toEqual(baseline.nextActions);
      expect(forged.learning).toEqual(baseline.learning);
    });
  });

  it('reports explicit post-tick child activity without calling it an active tick', async () => {
    await withFakeNow(new Date('2026-07-03T00:01:00.000Z'), async () => {
      writeRunningDaemon(harness.getTmpHome(), [], '2026-07-03T00:00:30.000Z');
      writeDaemonLock(harness.getTmpHome(), '2026-07-03T00:01:00.000Z');
      expect(writeDaemonActivity({
        instanceId: '123e4567-e89b-42d3-a456-426614174002',
        daemonStartedAt: '2026-07-03T00:00:00.000Z',
        phase: 'post-tick',
        activeChildren: 2,
      })).toBe(true);

      const status = await buildFleetStatus(baseConfig());
      const daemonSource = status.autonomousShipReadiness?.sources.find((source) => source.id === 'daemon');
      expect(status.daemon.tickInProgress).toBeUndefined();
      expect(status.daemon.childActivity).toBe(true);
      expect(status.daemon.activity).toMatchObject({
        sourceState: 'healthy', phase: 'post-tick', activeChildren: 2, ownerMatches: true,
      });
      expect(daemonSource).toMatchObject({
        status: 'healthy',
        detail: 'daemon running; last tick 2026-07-03T00:00:30.000Z',
      });
    });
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

});
