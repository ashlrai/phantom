/**
 * m49.fleet-status.test.ts — M49: fleet control plane + observability.
 *
 * Units under test:
 *   1. buildFleetStatus (src/core/fleet/status.ts) — READ-ONLY aggregation that
 *      NEVER throws. HOME is relocated to a fresh tmp dir per test so the whole
 *      ~/.ashlr surface (daemon state, quota ledger, backlog, inbox, kill
 *      switch) is isolated; restored afterward.
 *   2. formatFleetStatus (src/cli/fleet.ts) — the pure no-color formatter.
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

// ---------------------------------------------------------------------------
// HOME isolation
// ---------------------------------------------------------------------------

describe(
  'buildFleetStatus — read-only aggregation (M49)',
  { timeout: process.platform === 'win32' ? 90_000 : 15_000 },
  () => {
  it('reports operational learning as inactive without authenticated decisions and eligible assignments', async () => {
    const status = await buildFleetStatus(baseConfig());

    expect(status.routingLearningAuthority).toMatchObject({
      version: 1,
      state: 'inactive',
      operationalSteering: false,
      sourceQuality: {
        decisions: { authenticated: false },
        assignments: { denominatorComplete: false },
      },
      samples: { observed: 0, eligible: 0, minimumPerStratum: LEARNED_ROUTING_MIN_SAMPLES },
    });
    expect(status.routingLearningAuthority?.blockerCodes).toEqual(expect.arrayContaining([
      'decision-authenticity-unavailable',
      'assignment-denominator-incomplete',
      'sample-floor-unmet',
    ]));
    const decisionEvidence = status.autonomousShipReadiness?.evidenceMatrix?.sources
      .find((source) => source.id === 'decisions');
    expect(decisionEvidence).toMatchObject({
      label: 'Unsigned Decision Merge Gate',
      evidenceRole: 'merge-gate',
      eligibility: 'cold-start',
      applicability: 'required',
      actionSynthesis: 'observational-only',
    });
  });

  it('formats a healthy zero-attempt proposal funnel as withheld without rates', async () => {
    const status = await buildFleetStatus(baseConfig());
    const proposalFunnel = buildProposalFunnelObservability({
      events: [],
      sourceQuality: {
        sourceState: 'healthy',
        sourcePresent: true,
        complete: true,
        stopReasons: [],
        filesRead: 1,
        datedFilesRead: 1,
        looseFilesRead: 0,
        bytesRead: 0,
        rowsScanned: 0,
        invalidRows: 0,
        unreadableFiles: 0,
      },
      windowMs: 24 * 60 * 60 * 1000,
      eventLimit: 1_200,
    });

    const formatted = formatFleetStatus({ ...status, proposalFunnel });

    expect(formatted).toContain('Proposal funnel:');
    expect(formatted).toContain('sample:    0 canonical attempt(s) from 0 event(s)');
    expect(formatted).toContain('output:    withheld (insufficient-sample)');
    expect(formatted).toContain('diagnosis: insufficient-sample');
    expect(formatted).toContain('diagnostic hint (non-authoritative): collect-attempts');
    expect(formatted).not.toContain('reported proposal-created 0/0');
  });

  it('withholds dispatch and backend rates when canonical denominators are zero', async () => {
    const status = await buildFleetStatus(baseConfig());
    const outcomes = {
      proposalCreated: 0,
      emptyDiff: 0,
      gateBlocked: 0,
      engineFailed: 0,
      cancelled: 1,
      sandboxFailed: 0,
      proposalCaptureError: 0,
      proposalDisabled: 0,
      unknown: 0,
    };
    const formatted = formatFleetStatus({
      ...status,
      dispatchProductionSource: {
        sourceState: 'healthy',
        sourcePresent: true,
        complete: true,
        stopReasons: [],
        filesRead: 1,
        datedFilesRead: 1,
        looseFilesRead: 0,
        bytesRead: 100,
        rowsScanned: 1,
        invalidRows: 0,
        unreadableFiles: 0,
      },
      dispatchProduction: {
        windowHours: 24,
        events: 1,
        attempts: 0,
        proposalsCreated: 0,
        noProposal: 0,
        cancelledEvents: 1,
        spentUsd: 0,
        outcomes,
        topReasons: [],
        byBackend: [{
          key: 'local-coder',
          backend: 'local-coder',
          attempts: 0,
          proposalsCreated: 0,
          noProposal: 0,
          spentUsd: 0,
          outcomes,
          topReasons: [],
        }],
        bySource: [],
        byRepo: [],
        byBackendModel: [],
        byBackendSource: [],
      },
    });

    expect(formatted).toContain('reported proposal-created 0/0 (—)');
    expect(formatted).toContain('local-coder 0/0 —');
    expect(formatted).not.toContain('0/0 0%');
  });

  const harness = installM49HomeHarness();

  it('includes read-only disk attribution in status JSON and human output', async () => {
    const reader = await import('../src/core/fleet/disk-attribution.js');
    const disk = await reader.readFleetDiskAttribution({ runsRoot: join(harness.getTmpHome(), 'runs'), wtRoot: join(harness.getTmpHome(), 'wt'), ps: () => '' });
    const read = vi.spyOn(reader, 'readFleetDiskAttribution').mockResolvedValue(disk);
    const config = vi.spyOn(await import('../src/core/config.js'), 'loadConfig').mockReturnValue(baseConfig());
    let output = '';
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
    try {
      expect(await cmdFleet(['status', '--json'])).toBe(0);
      const status = JSON.parse(output) as FleetStatus;
      expect(status.disk).toEqual(disk);
      expect(formatFleetStatus(status)).toContain('Largest safe cleanup candidates: none proven');
    } finally { read.mockRestore(); config.mockRestore(); stdout.mockRestore(); }
  });

  it('returns the full shape with sane fallbacks on an empty ~/.ashlr', async () => {
    const cfg = baseConfig();
    const s = await buildFleetStatus(cfg);

    // Shape
    expect(typeof s.generatedAt).toBe('string');
    expect(Date.parse(s.generatedAt)).not.toBeNaN();
    expect(s.buildIdentity).toEqual({
      schemaVersion: 1,
      packageVersion: null,
      revision: null,
      dirty: null,
      provenance: 'unavailable',
    });
    expect(s.daemon).toBeDefined();
    expect(s.backends).toBeInstanceOf(Array);
    expect(s.queue).toBeDefined();
    expect(s.proposals).toBeDefined();
    expect(s.merges).toBeDefined();

    // Fallbacks on a pristine HOME
    expect(s.killed).toBe(false);
    expect(s.daemon.running).toBe(false);
    expect(s.daemon.lastTickAt).toBeNull();
    expect(s.daemon.todaySpentUsd).toBe(0);
    expect(s.queue.backlogItems).toBe(0);
    expect(s.queue.next).toBeUndefined();
    expect(s.queue.shared).toBeUndefined();
    expect(s.repairHandoffRollout).toMatchObject({
      writerEnabled: false,
      phase: 'reader-only',
      sourceState: 'missing',
      v1Authorities: 0,
      v2Authorities: 0,
      eligibleOrdinaryItems: null,
      action: 'inspect-source',
    });
    expect(s.proposals.pending).toBe(0);
    expect(s.proposals.frontierPending).toBe(0);
    expect(s.proposals.applied).toBe(0);
    expect(s.proposals.authority).toMatchObject({
      gate: 'unavailable',
      detail: expect.stringContaining('missing source is absent'),
    });
    expect(s.merges.recent).toBe(0);
    expect(s.merges).toMatchObject({
      reportedByTicks: 0,
      sourceQuality: {
        sourceState: 'missing',
        sourcePresent: false,
        complete: true,
      },
    });
    expect(s.judgeTraceSource).toMatchObject({
      sourceState: 'missing',
      sourcePresent: false,
      complete: true,
    });
    expect(s.postMergeSource).toMatchObject({
      sourceState: 'missing',
      sourcePresent: false,
      complete: false,
    });
    expect(s.postMergeCohort).toBeUndefined();
    expect(s.autonomousShipReadiness?.evidenceMatrix?.sources.find(
      (source) => source.id === 'post-merge',
    )).toMatchObject({ evidenceRole: 'forensics', eligibility: 'observational' });
    const win = process.platform === 'win32';
    expect(s.cutoffCheckpoints).toMatchObject({
      state: win ? 'unsupported' : 'missing', freshness: win ? 'unsupported' : 'unknown', releasedCheckpoints: 0,
      captureScheduler: { sourceState: win ? 'unsupported' : 'missing', state: win ? 'unsupported' : 'due' },
      authority: 'observation-only', evidenceRole: 'forensics', eligibility: 'observational',
      cutoffAuthority: false, denominatorComplete: false, policyEligible: false,
      rollbackProtected: false, historicalAuthority: false,
    });
    expect(Object.keys(s.cutoffCheckpoints!).sort()).toEqual([
      'ageMs', 'authority', 'captureScheduler', 'complete', 'cutoffAuthority', 'denominatorComplete',
      'eligibility', 'evidenceRole', 'freshness', 'historicalAuthority', 'latestCapturedAt',
      'physicalRows', 'policyEligible', 'releasedCheckpoints', 'rollbackProtected', 'staleAfterMs',
      'state', 'stopReasons', 'unreleasedRows', 'version',
    ].sort());
    const cutoffPayload = JSON.stringify(s.cutoffCheckpoints);
    for (const forbidden of ['checkpoints', 'snapshot', 'entryDigest', 'rootDigest', 'repositoryIdentities']) {
      expect(cutoffPayload).not.toContain(`"${forbidden}"`);
    }
    expect(formatFleetStatus(s)).toContain('Cutoff checkpoints (observation only):');
    expect(formatFleetStatus(s)).toContain('cutoff=false, denominator=false, policy=false');
    expect(s.autonomyEffectiveness).toMatchObject({
      phase: 'control-blocked',
      canAutoMergeNow: false,
      bottleneck: 'control',
      counts: {
        backlogItems: 0,
        pendingProposals: 0,
        preflightReady: 0,
      },
    });
    expect(s.autonomousShipReadiness).toMatchObject({
      verdict: 'blocked',
      confidence: 'low',
      topBlocker: { id: 'daemon-activation-blocked' },
      sourceSummary: expect.objectContaining({
        blocked: expect.any(Number),
        unknown: expect.any(Number),
      }),
    });
    expect(s.autonomousShipReadiness?.sourceSummary.healthy)
      .toBeLessThan(s.autonomousShipReadiness?.sources.length ?? 0);
    expect(s.missionBrief).toMatchObject({
      directive: 'Inspect daemon activation authority',
      confidence: 'low',
      blocker: { id: 'daemon-activation-blocked' },
      action: { id: 'inspect-daemon-activation' },
      evidence: {
        readinessVerdict: 'blocked',
        effectivenessPhase: 'control-blocked',
        queueBacklogItems: 0,
        pendingProposals: 0,
        preflightReady: 0,
      },
    });
    expect(s.daemon.activation).toMatchObject({
      authority: 'observation-only',
      state: 'blocked',
      commandEligible: false,
      trustRootCount: 0,
      residentAuthorized: false,
      installAuthorized: false,
      repairAuthorized: false,
      reason: 'no-trusted-activation-roots',
    });
    expect(s.missionBrief?.whyNow).toContain('no-trusted-activation-roots');
    const inspectActivation = s.nextActions?.find(
      (action) => action.id === 'inspect-daemon-activation',
    );
    expect(inspectActivation?.commands).toEqual([
      expect.objectContaining({
        label: 'Inspect daemon status',
        argv: ['ashlr', 'daemon', 'status'],
        shell: 'ashlr daemon status',
        safety: 'read-only',
      }),
    ]);
    expect(s.nextActions?.find((action) => action.id === 'start-daemon')).toBeUndefined();
    const blockedActivationCommands = s.nextActions?.flatMap((action) => action.commands ?? []) ?? [];
    expect(blockedActivationCommands.length).toBeGreaterThan(0);
    expect(inspectActivation?.commands?.every((command) => command.safety === 'read-only')).toBe(true);
    expect(blockedActivationCommands.some((command) =>
      command.argv.slice(0, 3).join(' ') === 'ashlr daemon start'
      || command.argv.join(' ') === 'ashlr daemon install'
      || command.endpointPath === '/api/daemon/service/repair'
    )).toBe(false);
    expect(formatFleetStatus(s)).toContain(
      'activation:    proposal-once=blocked (no-trusted-activation-roots; observation-only)',
    );
    expect(s.autonomy).toMatchObject({
      evidencePacks: 0,
      latestAt: null,
      allowed: 0,
      denied: 0,
      authorityState: 'cold-start',
      protocols: { sealedV3: 0, legacy: 0 },
      sourceQuality: { sourceState: 'missing', sourcePresent: false, complete: true },
    });
    expect(s.autonomyDirection).toMatchObject({
      confidence: expect.any(String),
      resources: {
        posture: expect.any(String),
        constrained: expect.any(Number),
        depleted: expect.any(Number),
      },
      guardHealth: {
        blocked: expect.any(Boolean),
        blocks: expect.any(Number),
      },
      budgets: {
        daemonBudgetLevel: expect.any(String),
        daemonSpentTodayUsd: 0,
      },
    });
    expect(['pause', 'local-only', 'verify-only', 'backlog-build', 'auto-merge-ready']).toContain(
      s.autonomyDirection?.mode,
    );
  });

  it('keeps host reconciliation read-only when stopped activation is blocked', async () => {
    const cfg = baseConfig();
    const awaitingHost = createProposal(
      {
        repo: join(harness.getTmpHome(), 'repo-awaiting-host'),
        origin: 'agent',
        kind: 'patch',
        title: 'Awaiting host merge while activation is blocked',
        summary: 'The host reconciliation action must not create activation authority.',
        diff: docsDiff('awaiting-host-blocked-activation'),
      },
      cfg,
    );
    setStatus(awaitingHost.id, 'awaiting-host-merge');

    const status = await buildFleetStatus(cfg);
    const reconcile = status.nextActions?.find((action) => action.id === 'reconcile-host-prs');

    expect(status.daemon).toMatchObject({
      running: false,
      activation: {
        commandEligible: false,
        reason: 'no-trusted-activation-roots',
      },
    });
    expect(status.nextActions?.find((action) => action.id === 'inspect-daemon-activation'))
      .toBeDefined();
    expect(reconcile).toMatchObject({
      label: 'Inspect host PR reconciliation',
      commands: [
        { argv: ['ashlr', 'inbox', '--json'], safety: 'read-only' },
        { argv: ['ashlr', 'fleet', 'status', '--json'], safety: 'read-only' },
      ],
    });
    expect(status.nextActions?.flatMap((action) => action.commands ?? []).some((command) =>
      command.argv.join(' ') === 'ashlr daemon start --once'
      || command.argv.join(' ') === 'ashlr daemon start'
      || command.argv.join(' ') === 'ashlr daemon install'
      || command.endpointPath === '/api/daemon/service/repair'
    )).toBe(false);
  });

  it('derives recent landed work once from authenticated proposal evidence, never tick aggregates', async () => {
    await withFakeNow(new Date('2026-07-14T12:00:00.000Z'), async () => {
      seedAuthenticatedRealizedProposal(
        harness.getTmpHome(),
        'prop-landed-current-0001',
        '2026-07-14T10:00:00.000Z',
      );
      seedAuthenticatedRealizedProposal(
        harness.getTmpHome(),
        'prop-landed-future-0002',
        '2099-07-14T10:00:00.000Z',
      );
      writeRunningDaemon(harness.getTmpHome(), [
        { ts: 'not-a-time', itemsConsidered: 0, proposalsCreated: 0, spentUsd: 0, reason: 'legacy', merged: 2 },
        { ts: '2099-07-14T10:00:00.000Z', itemsConsidered: 0, proposalsCreated: 0, spentUsd: 0, reason: 'future', merged: 3 },
        { ts: '2026-07-14T10:05:00.000Z', itemsConsidered: 0, proposalsCreated: 0, spentUsd: 0, reason: 'duplicate aggregate', merged: 4 },
      ], '2026-07-14T10:05:00.000Z');

      const status = await buildFleetStatus(baseConfig());
      expect(status.merges).toMatchObject({
        recent: 1,
        reportedByTicks: 9,
        sourceQuality: {
          sourceState: 'healthy',
          sourcePresent: true,
          complete: true,
          filesDiscovered: 2,
          filesRead: 2,
          invalidFiles: 0,
          unreadableFiles: 0,
        },
      });
    });
  });

  it('recommends only an exact one-shot start for a snapshot-valid activation candidate', async () => {
    const inspection = vi.spyOn(activationPermit, 'inspectDaemonActivationPermit').mockReturnValue({
      schemaVersion: 1,
      policyVersion: 'm461-proposal-once-v1',
      authority: 'observation-only',
      sourceState: 'healthy',
      state: 'ready',
      commandEligible: true,
      requestedShape: 'proposal-once',
      trustRootCount: 1,
      residentAuthorized: false,
      residentStandingAuthorized: false,
      installAuthorized: false,
      repairAuthorized: false,
      reason: 'valid-proposal-once-permit',
    });

    try {
      const status = await buildFleetStatus(baseConfig());
      const start = status.nextActions?.find((action) => action.id === 'start-daemon');

      expect(status.daemon.activation).toMatchObject({
        authority: 'observation-only',
        state: 'ready',
        commandEligible: true,
      });
      expect(start).toMatchObject({
        label: 'Start one proposal cycle',
        commands: [{
          label: 'Start one proposal cycle',
          argv: ['ashlr', 'daemon', 'start', '--once'],
          shell: 'ashlr daemon start --once',
          safety: 'autonomous-dispatch',
        }],
      });
      expect(start?.commands).toHaveLength(1);
      expect(status.nextActions?.flatMap((action) => action.commands ?? []).some((command) =>
        command.argv.join(' ') === 'ashlr daemon start'
        || command.argv.join(' ') === 'ashlr daemon install'
        || command.endpointPath === '/api/daemon/service/repair'
      )).toBe(false);
      expect(status.autonomousShipReadiness?.topBlocker?.id).toBe('daemon-stopped');
      expect(status.missionBrief).toMatchObject({
        directive: 'Start one proposal cycle',
        action: { id: 'start-daemon' },
      });
    } finally {
      inspection.mockRestore();
    }
  });

  it('surfaces degraded proposal truth instead of presenting a healthy landed zero', async () => {
    const inbox = join(harness.getTmpHome(), '.ashlr', 'inbox');
    const observed = createProposal({
      repo: join(harness.getTmpHome(), 'repo'),
      origin: 'agent',
      kind: 'patch',
      title: 'Observed proposal from degraded source',
      summary: 'This row is visible but cannot establish complete proposal authority.',
    });
    expect(observed.status).toBe('pending');
    expect(existsSync(join(inbox, `${observed.id}.json`))).toBe(true);
    writeFileSync(join(inbox, 'broken.json'), '{not-json', 'utf8');
    writeRunningDaemon(harness.getTmpHome(), [
      { ts: '2026-07-14T10:00:00.000Z', itemsConsidered: 0, proposalsCreated: 0, spentUsd: 0, reason: 'legacy', merged: 5 },
    ]);

    const status = await buildFleetStatus(withFoundry({ autoMerge: { enabled: true } }));
    expect(status.proposals).toMatchObject({
      pending: 1,
      sourceQuality: {
        sourceState: 'degraded',
        complete: false,
        invalidFiles: 1,
      },
      authority: { gate: 'unavailable' },
    });
    expect(status.proposals.sourceQuality?.stopReasons).toContain('invalid-file');
    expect(status.autoMergeReadiness).toBeUndefined();
    expect(status.autonomousShipReadiness?.sources.find((source) => source.id === 'auto-merge'))
      .toMatchObject({ status: 'unavailable' });
    expect(status.autonomyEffectiveness).toMatchObject({
      phase: 'merge-blocked',
      canAutoMergeNow: false,
      bottleneck: 'merge-gate',
    });
    expect(status.autonomyEffectiveness?.summary).toContain('complete healthy proposal source');
    expect(observed.status).toBe('pending');
    expect(status.merges.recent).toBe(0);
    expect(status.merges.reportedByTicks).toBe(5);
    expect(status.merges.sourceQuality).toMatchObject({
      sourceState: 'degraded',
      sourcePresent: true,
      complete: false,
      invalidFiles: 1,
    });
    expect(status.merges.sourceQuality?.stopReasons).toContain('invalid-file');
  });

  it('keeps auto-merge authority available for a complete 513-proposal source', async () => {
    const inbox = join(harness.getTmpHome(), '.ashlr', 'inbox');
    const proposalRepo = join(harness.getTmpHome(), 'proposal-file-bound-repo');
    mkdirSync(inbox, { recursive: true });
    mkdirSync(proposalRepo, { recursive: true });
    for (let index = 0; index < 513; index++) {
      const id = `proposal-partial-source-${String(index).padStart(4, '0')}`;
      const proposal: Proposal = {
        id,
        repo: proposalRepo,
        origin: 'agent',
        kind: 'patch',
        title: `Partial source proposal ${index}`,
        summary: 'Valid bounded proposal enumeration fixture.',
        status: 'pending',
        createdAt: '2026-07-14T10:00:00.000Z',
      };
      writeFileSync(join(inbox, `${id}.json`), JSON.stringify(proposal), 'utf8');
    }
    writeRunningDaemon(harness.getTmpHome(), []);

    const status = await buildFleetStatus(withFoundry({ autoMerge: { enabled: true } }));

    expect(status.proposals.pending).toBe(513);
    expect(status.proposals.sourceQuality).toMatchObject({
      sourceState: 'healthy',
      sourcePresent: true,
      complete: true,
      filesDiscovered: 513,
      filesRead: 513,
      stopReasons: [],
    });
    expect(status.proposals.authority).toMatchObject({
      gate: 'ready',
      detail: expect.stringContaining('513/513 files read'),
    });
    expect(status.autoMergeReadiness).toMatchObject({ pending: 513 });
    expect(status.autonomousShipReadiness?.sources.find((source) => source.id === 'auto-merge'))
      .not.toMatchObject({ status: 'unavailable' });
  });

  it('keeps degraded cutoff observations structurally outside readiness and mission authority', async () => {
    const cfg = baseConfig();
    const missing = await buildFleetStatus(cfg);
    const fleetDir = join(process.env.ASHLR_HOME!, 'fleet');
    mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(fleetDir, 'cutoff-observation-checkpoints.jsonl'), 'broken\n', { mode: 0o600 });
    writeFileSync(join(fleetDir, 'cutoff-observation-checkpoints.root.json'), 'broken\n', { mode: 0o600 });
    writeFileSync(join(fleetDir, 'cutoff-observation-scheduler.json'), 'broken\n', { mode: 0o600 });

    const degraded = await buildFleetStatus(cfg);
    const win = process.platform === 'win32';
    expect(degraded.cutoffCheckpoints).toMatchObject({
      state: win ? 'unsupported' : 'degraded',
      freshness: win ? 'unsupported' : 'unknown',
      complete: false,
      captureScheduler: {
        sourceState: win ? 'unsupported' : 'degraded',
        state: win ? 'unsupported' : 'degraded',
      },
      cutoffAuthority: false, denominatorComplete: false, policyEligible: false,
    });
    const authorityProjection = (status: typeof missing) => JSON.parse(JSON.stringify({
      autoMergeReadiness: status.autoMergeReadiness,
      evidencePolicy: status.evidencePolicy,
      autonomyDirection: status.autonomyDirection,
      autonomyEffectiveness: status.autonomyEffectiveness,
      autonomousShipReadiness: status.autonomousShipReadiness,
      missionBrief: status.missionBrief,
      nextActions: status.nextActions,
    }, (key, value) => [
      'generatedAt', 'observedAt', 'ageMs', 'freshestAt', 'stalestAt', 'maxAgeMs',
    ].includes(key) ? undefined : value));
    expect(authorityProjection(degraded)).toEqual(authorityProjection(missing));
  });

  it('classifies repair handoff rollout phases and next actions deterministically', () => {
    const healthy = {
      sourceState: 'healthy' as const,
      v1Authorities: 22,
      v2Authorities: 0,
      v1PhysicalRows: 22,
      v2PhysicalRows: 0,
      invalidRows: 0,
      conflictingIds: 0,
      limitExceeded: false,
      aliasFamilies: 0,
      latestV2At: null,
      currentActivationV2Authorities: 0,
      unboundV2Authorities: 0,
      latestCurrentActivationV2At: null,
      authorityDigest: 'a'.repeat(64),
    };
    expect(buildRepairHandoffRolloutStatus(healthy, false, 0)).toMatchObject({
      phase: 'reader-only', action: 'wait-ordinary-parent', writerEnabled: false,
      eligibleOrdinaryItems: 0,
    });
    expect(buildRepairHandoffRolloutStatus(healthy, false, null)).toMatchObject({
      phase: 'reader-only', action: 'inspect-source', writerEnabled: false,
      eligibleOrdinaryItems: null,
    });
    expect(buildRepairHandoffRolloutStatus(healthy, false, 2)).toMatchObject({
      phase: 'reader-only', action: 'enable-canary', writerEnabled: false,
      eligibleOrdinaryItems: 2,
    });
    expect(buildRepairHandoffRolloutStatus(healthy, true, 0)).toMatchObject({
      phase: 'awaiting-evidence', action: 'wait-ordinary-parent', writerEnabled: true,
    });
    expect(buildRepairHandoffRolloutStatus(healthy, true, 2)).toMatchObject({
      phase: 'awaiting-evidence', action: 'observe-writer', eligibleOrdinaryItems: 2,
    });
    expect(buildRepairHandoffRolloutStatus(healthy, true, null)).toMatchObject({
      phase: 'awaiting-evidence', action: 'inspect-source', eligibleOrdinaryItems: null,
    });
    expect(buildRepairHandoffRolloutStatus({
      ...healthy,
      v1Authorities: 0,
      v1PhysicalRows: 0,
      v2Authorities: 1,
      v2PhysicalRows: 1,
      latestV2At: '2026-07-11T15:00:00.000Z',
    }, true, 0)).toMatchObject({
      phase: 'v2-healthy', action: 'observe-projection', projectionObserved: false,
    });
    expect(buildRepairHandoffRolloutStatus({
      ...healthy,
      v2Authorities: 1,
      v2PhysicalRows: 1,
      aliasFamilies: 1,
      latestV2At: '2026-07-11T15:00:00.000Z',
    }, true, 0)).toMatchObject({
      phase: 'mixed-healthy', action: 'observe-projection', v2Authorities: 1,
    });
    expect(buildRepairHandoffRolloutStatus({
      ...healthy,
      v2Authorities: 1,
      v2PhysicalRows: 1,
      aliasFamilies: 1,
      latestV2At: '2026-07-11T15:00:00.000Z',
    }, true, 0, '2026-07-11T15:05:00.000Z')).toMatchObject({
      phase: 'mixed-healthy',
      action: 'retain-writer',
      projectionObserved: true,
      projectionTickAt: '2026-07-11T15:05:00.000Z',
    });
    expect(buildRepairHandoffRolloutStatus({
      ...healthy,
      sourceState: 'degraded',
      invalidRows: 1,
    }, true, 1)).toMatchObject({
      phase: 'degraded', action: 'rollback-writer', invalidRows: 1,
    });
    expect(buildRepairHandoffRolloutStatus({
      ...healthy,
      limitExceeded: true,
    }, false, 0)).toMatchObject({
      phase: 'degraded', action: 'inspect-source', limitExceeded: true,
    });
    expect(buildRepairHandoffRolloutStatus({
      ...healthy,
      v2Authorities: 4,
      v2PhysicalRows: 4,
      currentActivationV2Authorities: 0,
      unboundV2Authorities: 4,
      latestV2At: '2026-07-11T15:00:00.000Z',
    }, true, 2, null, {
      activationAware: true,
      effective: true,
      activation: {
        id: '11111111-1111-4111-8111-111111111111',
        activatedAt: '2026-07-12T15:00:00.000Z',
      },
    })).toMatchObject({
      phase: 'awaiting-evidence',
      action: 'observe-writer',
      v2Authorities: 4,
      currentActivationV2Authorities: 0,
      unboundV2Authorities: 4,
    });
    expect(buildRepairHandoffRolloutStatus(healthy, true, 2, null, {
      activationAware: true,
      effective: false,
      blockedReason: 'shared-queue-filesystem',
    })).toMatchObject({
      phase: 'blocked',
      action: 'repair-writer-config',
      writerConfigured: true,
      writerEffective: false,
      writerBlockedReason: 'shared-queue-filesystem',
    });
  });

  it('does not report absent ordinary work when writer-on queue evidence is missing', async () => {
    const status = await buildFleetStatus(withFoundry({ repairHandoffV2Write: true }));
    expect(status.repairHandoffRollout).toMatchObject({
      writerEnabled: true,
      writerEffective: false,
      writerBlockedReason: 'missing-activation',
      phase: 'blocked',
      eligibleOrdinaryItems: null,
      action: 'repair-writer-config',
    });
  });

  it('reports a configured v2 writer as ineffective in filesystem shared-queue mode', async () => {
    const sharedPath = join(harness.getTmpHome(), 'shared-fleet');
    mkdirSync(sharedPath, { recursive: true });
    const cfg = withFoundry({
      repairHandoffV2Write: true,
      repairHandoffV2Activation: {
        id: '11111111-1111-4111-8111-111111111111',
        activatedAt: '2026-07-12T15:00:00.000Z',
      },
    });
    cfg.fleet = { sharedQueue: { mode: 'filesystem', path: sharedPath } };
    const status = await buildFleetStatus(cfg);
    expect(status.repairHandoffRollout).toMatchObject({
      writerConfigured: true,
      writerEnabled: true,
      writerEffective: false,
      writerBlockedReason: 'shared-queue-filesystem',
      phase: 'blocked',
      action: 'repair-writer-config',
    });
  });

  it('blocks a configured v2 writer whose activation timestamp is in the future', async () => {
    const status = await buildFleetStatus(withFoundry({
      repairHandoffV2Write: true,
      repairHandoffV2Activation: {
        id: '11111111-1111-4111-8111-111111111111',
        activatedAt: '2999-01-01T00:00:00.000Z',
      },
    }));
    expect(status.repairHandoffRollout).toMatchObject({
      writerConfigured: true,
      writerEffective: false,
      writerBlockedReason: 'activation-in-future',
      phase: 'blocked',
      action: 'repair-writer-config',
    });
  });

  it('requires an exact persisted authority digest for projection evidence', () => {
    const tick = (ts: string, digest: string, activationId?: string): DaemonTick => ({
      ts,
      itemsConsidered: 0,
      proposalsCreated: 0,
      spentUsd: 0,
      reason: 'no-backlog',
      producerMaintenance: {
        selfHeal: false,
        invent: false,
        ancillary: false,
        proposalRepair: true,
        repairHandoffSourceState: 'healthy',
        repairHandoffAuthorityDigest: digest,
        ...(activationId ? {
          repairHandoffActivationId: activationId,
          repairHandoffActivatedAt: '2026-07-11T15:00:00.000Z',
          repairHandoffActivationAuthorities: 1,
          repairHandoffActivationAuthorityDigest: 'c'.repeat(64),
        } : {}),
        repairHandoffInvalidRows: 0,
        repairHandoffConflictingIds: 0,
        dispatchRepairLifecycleUnavailable: 0,
        repairHandoffCompactionUnavailable: 0,
        proposalRepairInboxAvailable: true,
      },
    });
    expect(repairHandoffProjectionTick([
      tick('2026-07-11T16:00:00.000Z', 'a'.repeat(64)),
    ], 'b'.repeat(64))).toBeNull();
    expect(repairHandoffProjectionTick([
      tick('2026-07-10T13:00:00.000Z', 'b'.repeat(64)),
    ], 'b'.repeat(64))).toBe('2026-07-10T13:00:00.000Z');
    const proof = {
      id: '22222222-2222-4222-8222-222222222222',
      activatedAt: '2026-07-11T15:00:00.000Z',
      authorities: 1,
      authorityDigest: 'c'.repeat(64),
    };
    expect(repairHandoffProjectionTick([
      tick('2026-07-11T16:00:00.000Z', 'b'.repeat(64), '11111111-1111-4111-8111-111111111111'),
    ], 'b'.repeat(64), proof.activatedAt, proof)).toBeNull();
    expect(repairHandoffProjectionTick([
      tick('2026-07-11T16:00:00.000Z', 'b'.repeat(64), proof.id),
    ], 'b'.repeat(64), proof.activatedAt, proof)).toBe('2026-07-11T16:00:00.000Z');

    const retainedUnavailable = tick('2026-07-11T17:00:00.000Z', 'b'.repeat(64), proof.id);
    retainedUnavailable.producerMaintenance!.dispatchRepairLifecycleUnavailable = 2;
    expect(repairHandoffProjectionTick([
      retainedUnavailable,
    ], 'b'.repeat(64), proof.activatedAt, proof)).toBe('2026-07-11T17:00:00.000Z');

    const degradedProposals = tick('2026-07-11T18:00:00.000Z', 'b'.repeat(64), proof.id);
    degradedProposals.producerMaintenance!.proposalRepairInboxAvailable = false;
    expect(repairHandoffProjectionTick([
      degradedProposals,
    ], 'b'.repeat(64), proof.activatedAt, proof)).toBeNull();
  });

  it('does not refresh, persist, or audit backlog while building a status snapshot', async () => {
    const cfg = baseConfig();
    const s = await buildFleetStatus(cfg);

    expect(s.queue.backlogItems).toBe(0);
    expect(existsSync(join(harness.getTmpHome(), '.ashlr', 'backlog.json'))).toBe(false);
    expect(existsSync(join(harness.getTmpHome(), '.ashlr', 'audit'))).toBe(false);
  });

  it('reports backlog count from the last persisted backlog snapshot only', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    const item = {
      id: 'repo:goal:one',
      repo,
      source: 'goal',
      title: 'Advance goal one',
      detail: 'detail',
      value: 4,
      effort: 2,
      score: 2,
      tags: ['goal'],
      ts: '2026-07-01T00:00:00.000Z',
    };
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        repos: [repo],
        items: [
          item,
          { ...item, id: 'repo:goal:two', title: 'Advance goal two' },
          { ...item, id: 'stale:goal:tmp', repo: '/tmp/ashlr-deleted-fixture', title: 'Stale test fixture' },
        ],
      }),
      'utf8',
    );

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.backlogItems).toBe(2);
    expect(s.queue.eligibleBacklogItems).toBe(2);
    expect(s.queue.cooldownItems).toBe(0);
    expect(s.queue.pendingItems).toBe(0);
    expect(s.queue.nextEligibleAt).toBeNull();
    expect(s.queue.repos).toEqual({
      enrolled: 1,
      existing: 1,
      withBacklog: 1,
      silent: 0,
      executionProfiles: {
        reposWithProjects: 0,
        reposWithVerifyCommands: 0,
        reposMissingVerifyCommands: 1,
        reposWithVerifyContracts: 0,
        reposWithValidVerifyContracts: 0,
        reposWithExplicitMergeContracts: 0,
        reposMissingExplicitMergeContracts: 1,
        missingVerifyCommands: [
          {
            repo,
            name: 'repo',
            projectKinds: [],
            reason: 'no recognized project manifests or ashlr.verify.json',
          },
        ],
        missingExplicitMergeContracts: [
          {
            repo,
            name: 'repo',
            projectKinds: [],
            reason: 'missing ashlr.verify.json merge-profile contract',
          },
        ],
        packageManagers: [],
      },
      byTier: [{ tier: 'inventory', repos: 1, items: 2 }],
      top: [{ repo, items: 2 }],
    });
    expect(s.queue.next).toEqual([
      {
        id: 'repo:goal:one',
        title: 'Advance goal one',
        repo,
        source: 'goal',
        score: 2,
      },
      {
        id: 'repo:goal:two',
        title: 'Advance goal two',
        repo,
        source: 'goal',
        score: 2,
      },
    ]);
    expect(s.autonomyEffectiveness).toMatchObject({
      phase: 'control-blocked',
      bottleneck: 'control',
      counts: {
        backlogItems: 2,
        pendingProposals: 0,
      },
    });
    expect(existsSync(join(harness.getTmpHome(), '.ashlr', 'audit'))).toBe(false);
  });

  it('surfaces goal focus mode without refreshing or expanding backlog', async () => {
    const repo = join(harness.getTmpHome(), 'repo-focus');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeBacklogItem(repo, 'repo-focus:goal:one', 'Advance active goal', 5, 'goal'),
      makeBacklogItem(repo, 'repo-focus:invent:one', 'Invent broad feature', 4, 'invent'),
    ]);
    writeGoalRecords(harness.getTmpHome(), [
      makeGoalRecord(repo, 'goal-focus-a'),
      makeGoalRecord(repo, 'goal-focus-b'),
      makeGoalRecord(repo, 'goal-focus-c'),
      makeGoalRecord(repo, 'goal-focus-d', 'active', 'in-progress'),
      makeGoalRecord(repo, 'goal-focus-planning', 'planning'),
    ]);

    const s = await buildFleetStatus(withFoundry({ goalFocusActiveThreshold: 4 }));

    expect(s.goalFocus).toMatchObject({
      enabled: true,
      activeThreshold: 4,
      activeGoalCount: 4,
      actionableActiveGoalCount: 4,
      planningGoalCount: 1,
      deferredNewGoalWork: true,
      reason: 'active-goal-work-in-flight',
      visibleGoalBacklogItems: 1,
      visibleInventBacklogItems: 1,
    });
    expect(s.nextActions).toContainEqual(expect.objectContaining({
      id: 'close-active-goals',
      label: 'Close active goals',
      detail: expect.stringContaining('holding new planning/invent work'),
    }));
    expect(formatFleetStatus(s)).toContain(
      'goal focus:    closing active goals (4/4 actionable active, 1 planning)',
    );
    expect(existsSync(join(harness.getTmpHome(), '.ashlr', 'audit'))).toBe(false);
  });

  it('keeps applied and verified milestones actionable without a realized witness', async () => {
    const repo = join(harness.getTmpHome(), 'repo-focus-complete');
    writeBacklogSnapshot(harness.getTmpHome(), repo, []);
    const proposal = createProposal(
      {
        repo,
        origin: 'agent',
        kind: 'patch',
        title: 'Verified goal milestone',
        summary: 'verified goal milestone',
        diff: docsDiff('goal-focus-complete'),
        verifyResult: { passed: true, source: 'manual' },
      },
      baseConfig(),
    );
    setStatus(proposal.id, 'applied');
    const goal = makeGoalRecord(repo, 'goal-focus-complete');
    goal.milestones[0]!.proposalId = proposal.id;
    writeGoalRecords(harness.getTmpHome(), [goal]);

    const s = await buildFleetStatus(withFoundry({ goalFocusActiveThreshold: 1 }));

    expect(s.goalFocus).toMatchObject({
      activeGoalCount: 1,
      actionableActiveGoalCount: 1,
      deferredNewGoalWork: true,
      reason: 'active-goal-work-in-flight',
    });
  });

  it('surfaces read-only lane locks from active goals, host handoffs, and unverified applied proposals', { timeout: process.platform === 'win32' ? 90_000 : 15_000 }, async () => {
    const repo = join(harness.getTmpHome(), 'repo-lanes');
    const cfg = baseConfig();
    const applied = createProposal(
      {
        repo,
        origin: 'agent',
        kind: 'patch',
        title: 'Applied without verification',
        summary: 'applied without verification',
        diff: docsDiff('unverified'),
      },
      cfg,
    );
    setStatus(applied.id, 'applied');
    const handoff = createProposal(
      {
        repo,
        origin: 'agent',
        kind: 'patch',
        title: 'Awaiting host merge',
        summary: 'remote handoff',
        diff: docsDiff('handoff'),
      },
      cfg,
    );
    setStatus(handoff.id, 'awaiting-host-merge');
    const outsideRepo = join(harness.getTmpHome(), 'outside-repo');
    const outsideApplied = createProposal(
      {
        repo: outsideRepo,
        origin: 'agent',
        kind: 'patch',
        title: 'Outside unverified applied',
        summary: 'outside repo',
        diff: docsDiff('outside'),
      },
      cfg,
    );
    setStatus(outsideApplied.id, 'applied');

    const staleGoal = makeGoalRecord(repo, 'goal-lane-a', 'active', 'in-progress');
    staleGoal.milestones[0]!.updatedAt = '2026-07-03T00:00:00.000Z';
    staleGoal.milestones[0]!.title = 'Recover token=abcdefghijklmnopqrstuvwxyz lane';
    const proposedGoal = makeGoalRecord(repo, 'goal-lane-b', 'active', 'proposed');
    proposedGoal.milestones[0]!.proposalId = applied.id;
    const outsideGoal = makeGoalRecord(outsideRepo, 'goal-outside', 'active', 'pending');

    writeBacklogSnapshot(harness.getTmpHome(), repo, [
      makeBacklogItem(repo, `goal:${staleGoal.id}:${staleGoal.milestones[0]!.id}`, 'Advance stale goal', 5, 'goal'),
      makeBacklogItem(
        repo,
        'repo-lanes:goal:abcdef0123',
        'Advance proposed goal',
        4,
        'goal',
        ['goal', proposedGoal.id, proposedGoal.milestones[0]!.id],
      ),
      makeBacklogItem(repo, 'invent:one', 'Invent unrelated thing', 3, 'invent'),
    ]);
    writeGoalRecords(harness.getTmpHome(), [staleGoal, proposedGoal, outsideGoal]);

    const s = await buildFleetStatus(cfg);

    expect(s.laneLocks).toMatchObject({
      active: 2,
      staleInProgress: 1,
      awaitingHostMerge: 1,
      unverifiedApplied: 1,
      lockedVisibleItems: 2,
      sourceQuality: {
        sourceState: 'healthy',
        complete: true,
        reasons: [],
      },
    });
    expect(s.laneLocks?.samples.map((sample) => sample.reason)).toEqual(
      expect.arrayContaining(['stale-in-progress', 'active-goal', 'awaiting-host-merge', 'unverified-applied']),
    );
    expect(s.laneLocks?.samples.every((sample) => !('diff' in sample))).toBe(true);
    expect(s.laneLocks?.samples.every((sample) => sample.repo === 'repo-lanes')).toBe(true);
    expect(JSON.stringify(s.laneLocks?.samples)).not.toContain(harness.getTmpHome());
    expect(JSON.stringify(s.laneLocks?.samples)).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(s.laneLocks?.samples.find((sample) => sample.reason === 'stale-in-progress')).not.toHaveProperty('title');
    expect(s.laneLocks?.samples.every((sample) => sample.goalId === undefined)).toBe(true);
    expect(s.laneLocks?.samples.every((sample) => sample.milestoneId === undefined)).toBe(true);
    expect(s.laneLocks?.samples.every((sample) => (
      sample.proposalId === undefined || /^p_[0-9a-f]{16}$/.test(sample.proposalId)
    ))).toBe(true);
    expect(formatFleetStatus(s)).toContain(
      'lane locks:    2 active, 1 stale, 1 handoff, 1 unverified, 2 visible locked',
    );
    const action = s.nextActions?.find((candidate) => candidate.id === 'recover-stale-goal-lanes');
    expect(action).toMatchObject({
      priority: 'high',
      label: 'Recover stale goal lanes',
    });
    expect(action).not.toHaveProperty('target');
    expect(action?.commands?.map((command) => command.argv)).toEqual([
      ['ashlr', 'goals', 'list', '--json'],
      ['ashlr', 'goals', 'recover-stale'],
    ]);
  });

  it('keeps authoritative empty, malformed, truncated, and partial lane sources distinct', async () => {
    const repo = join(harness.getTmpHome(), 'repo-lane-quality');
    writeBacklogSnapshot(harness.getTmpHome(), repo, []);

    const missing = await buildFleetStatus(baseConfig());
    expect(missing.laneLocks).toMatchObject({
      active: 0,
      sourceQuality: {
        sourceState: 'healthy',
        complete: true,
        reasons: [],
        sources: {
          goals: { sourceState: 'healthy', complete: true, reasons: [] },
          proposals: { sourceState: 'healthy', complete: true, reasons: [] },
        },
      },
    });

    const goalsDir = join(process.env.ASHLR_HOME!, 'goals');
    mkdirSync(goalsDir, { recursive: true });
    writeFileSync(join(goalsDir, 'malformed.json'), '{', 'utf8');
    const malformed = await buildFleetStatus(baseConfig());
    expect(malformed.laneLocks?.sourceQuality).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      reasons: expect.arrayContaining(['goals-incomplete', 'goals-unreadable']),
    });

    rmSync(goalsDir, { recursive: true, force: true });
    const manyGoals = Array.from({ length: 201 }, (_, index) =>
      makeGoalRecord(repo, `goal-quality-${String(index).padStart(3, '0')}`));
    writeGoalRecords(harness.getTmpHome(), manyGoals);
    const truncated = await buildFleetStatus(baseConfig());
    expect(truncated.laneLocks?.sourceQuality).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      reasons: expect.arrayContaining(['goals-incomplete', 'goals-limit-exceeded']),
    });

    rmSync(goalsDir, { recursive: true, force: true });
    writeGoalRecords(harness.getTmpHome(), [makeGoalRecord(repo, 'goal-quality-valid')]);
    const inboxDir = join(process.env.ASHLR_HOME!, 'inbox');
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(join(inboxDir, 'malformed.json'), '{', 'utf8');
    const partial = await buildFleetStatus(baseConfig());
    expect(partial.laneLocks?.sourceQuality).toMatchObject({
      sourceState: 'degraded',
      complete: false,
      reasons: expect.arrayContaining(['proposals-incomplete', 'proposals-invalid']),
    });
  });

  it('caps lane samples and bounds every source-quality reason list', () => {
    const repo = '/private/workspace/ashlr-hub';
    const proposals = Array.from({ length: 12 }, (_, index): Proposal => ({
      id: `proposal-${index}`,
      repo,
      origin: 'agent',
      kind: 'patch',
      title: `Proposal ${index}`,
      summary: 'bounded fixture',
      status: 'awaiting-host-merge',
      createdAt: '2026-07-03T00:00:00.000Z',
    }));
    const status = buildFleetLaneLocks({
      goals: [],
      proposals,
      visibleQueueItems: [],
      sampleLimit: 99,
      sourceQuality: {
        goals: { sourceState: 'missing', complete: false, reasons: ['goals-missing'] },
        proposals: {
          sourceState: 'degraded', complete: false,
          reasons: ['proposals-incomplete', 'proposals-invalid', 'proposals-unreadable', 'proposals-limit-exceeded'],
        },
        queue: {
          sourceState: 'degraded', complete: false,
          reasons: ['queue-missing', 'queue-incomplete', 'queue-stale', 'queue-unavailable'],
        },
      },
    });

    expect(status.samples).toHaveLength(8);
    expect(status.sourceQuality).toMatchObject({ sourceState: 'degraded', complete: false });
    expect(status.sourceQuality?.reasons).toHaveLength(8);
    expect(status.samples.every((sample) => sample.repo === 'ashlr-hub')).toBe(true);
    expect(JSON.stringify(status.samples)).not.toContain('/private/workspace');
  });

  it.each([
    ['NaN', Number.NaN, 8],
    ['positive infinity', Number.POSITIVE_INFINITY, 8],
    ['negative infinity', Number.NEGATIVE_INFINITY, 8],
    ['non-number', '12', 8],
    ['negative', -4, 0],
    ['fractional', 3.9, 3],
  ])('normalizes hostile %s lane sample limits', (_label, sampleLimit, expected) => {
    const proposals = Array.from({ length: 12 }, (_, index): Proposal => ({
      id: `proposal-hostile-limit-${index}`,
      repo: '/private/workspace/ashlr-hub',
      origin: 'agent',
      kind: 'patch',
      title: `Proposal ${index}`,
      summary: 'hostile limit fixture',
      status: 'awaiting-host-merge',
      createdAt: '2026-07-03T00:00:00.000Z',
    }));
    const status = buildFleetLaneLocks({
      goals: [],
      proposals,
      visibleQueueItems: [],
      sampleLimit: sampleLimit as number,
    });

    expect(status.samples).toHaveLength(expected);
    expect(status.samples.length).toBeLessThanOrEqual(8);
  });

  it('defaults omitted lane source quality to missing and incomplete', () => {
    const status = buildFleetLaneLocks({ goals: [], proposals: [], visibleQueueItems: [] });

    expect(status.sourceQuality).toMatchObject({
      sourceState: 'missing',
      complete: false,
      reasons: expect.arrayContaining(['goals-missing', 'proposals-missing', 'queue-missing']),
      sources: {
        goals: { sourceState: 'missing', complete: false, reasons: ['goals-missing'] },
        proposals: { sourceState: 'missing', complete: false, reasons: ['proposals-missing'] },
        queue: { sourceState: 'missing', complete: false, reasons: ['queue-missing'] },
      },
    });
  });

  it('normalizes an incomplete source that claims healthy to degraded', () => {
    const status = buildFleetLaneLocks({
      goals: [],
      proposals: [],
      visibleQueueItems: [],
      sourceQuality: {
        goals: { sourceState: 'healthy', complete: false, reasons: [] },
        proposals: { sourceState: 'healthy', complete: true, reasons: [] },
        queue: { sourceState: 'healthy', complete: true, reasons: [] },
      },
    });

    expect(status.sourceQuality).toMatchObject({ sourceState: 'degraded', complete: false });
    expect(status.sourceQuality?.sources.goals).toMatchObject({ sourceState: 'degraded', complete: false });
  });

  it('omits unquoted absolute paths and scrubs exactly bounded quoted paths from public lane titles', () => {
    const titles = [
      'Exact hidden file /private/customer/acme/repo/.env should disappear but useful context remains',
      'Keep useful prefix /opt/company/private/secrets.txt then verify relative src/core.ts remains',
      String.raw`Review C:\Users\mason\private\agent.log and keep release note`,
      String.raw`Share \\server\secret\plans\launch.txt today`,
      String.raw`Inspect "\\?\UNC\server\share\folder with space\launch.txt" without exposing it`,
      'Inspect "/Volumes/Client Data/acme/.env" without exposing it',
      'Forward UNC //server/share/private/launch.txt must disappear',
      'Keep docs https://example.com/path and useful release context',
    ];
    const proposals = titles.map((title, index): Proposal => ({
      id: `proposal-hostile-path-${index}`,
      repo: '/private/workspace/ashlr-hub',
      origin: 'agent',
      kind: 'patch',
      title,
      summary: 'hostile path fixture',
      status: 'awaiting-host-merge',
      createdAt: '2026-07-03T00:00:00.000Z',
    }));

    const status = buildFleetLaneLocks({ goals: [], proposals, visibleQueueItems: [] });
    const projectedTitles = status.samples.map((sample) => sample.title);
    const encoded = JSON.stringify(status.samples);

    expect(projectedTitles).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'Inspect [PATH] without exposing it',
      'Inspect [PATH] without exposing it',
      undefined,
      'Keep docs https://example.com/path and useful release context',
    ]);
    expect(encoded).not.toContain('/private/customer/acme/repo/.env');
    expect(encoded).not.toContain('/private');
    expect(encoded).not.toContain('customer');
    expect(encoded).not.toContain('acme');
    expect(encoded).not.toContain('.env');
    expect(encoded).not.toContain('/opt/company');
    expect(encoded).not.toContain('C:\\Users');
    expect(encoded).not.toContain('\\\\server\\secret');
    expect(encoded).not.toContain('Client Data');
    expect(encoded).not.toContain('folder with space');
    expect(encoded).not.toContain('//server/share');
    expect(encoded).not.toContain('src/core.ts');
    expect(projectedTitles.every((title) => (title?.length ?? 0) <= 120)).toBe(true);

    const goal = makeGoalRecord('/private/workspace/ashlr-hub', 'goal-hostile-path-title', 'active', 'in-progress');
    goal.milestones[0]!.title = 'Goal path /private/customer/acme/repo/.env should redact but keep milestone context';
    const goalStatus = buildFleetLaneLocks({ goals: [goal], proposals: [], visibleQueueItems: [] });
    const goalEncoded = JSON.stringify(goalStatus.samples);
    expect(goalStatus.samples[0]?.title).toBeUndefined();
    expect(goalEncoded).not.toContain('/private/customer/acme/repo/.env');
    expect(goalEncoded).not.toContain('customer');
    expect(goalEncoded).not.toContain('acme');
    expect(goalEncoded).not.toContain('.env');
  });

  it('replaces hostile goal and proposal references with opaque public handles', () => {
    const hostileReference = '/\u5ba2\u6237\u7532/private/token=abcdefghijklmnopqrstuvwxyz';
    const goal = makeGoalRecord('/\u5ba2\u6237\u7532/\u9879\u76ee', 'goal-safe', 'active', 'proposed');
    goal.milestones[0]!.proposalId = hostileReference;
    goal.milestones[0]!.title = 'Inspect /tmp/public then /\u041f\u0440\u043e\u0435\u043a\u0442\u044b/\u041a\u043b\u0438\u0435\u043d\u0442/secret.ts before release';
    const proposal: Proposal = {
      id: hostileReference,
      repo: '/\u041f\u0440\u043e\u0435\u043a\u0442\u044b/\u041a\u043b\u0438\u0435\u043d\u0442',
      origin: 'agent',
      kind: 'patch',
      title: 'Inspect /\u5ba2\u6237\u7532/\u9879\u76ee/secret.ts before release',
      summary: 'hostile reference fixture',
      status: 'awaiting-host-merge',
      createdAt: '2026-07-03T00:00:00.000Z',
    };

    const status = buildFleetLaneLocks({ goals: [goal], proposals: [proposal], visibleQueueItems: [] });
    const encoded = JSON.stringify(status.samples);

    expect(status.samples).toHaveLength(2);
    expect(status.samples.every((sample) => (
      sample.proposalId === undefined || /^p_[0-9a-f]{16}$/.test(sample.proposalId)
    ))).toBe(true);
    expect(status.samples.every((sample) => sample.repo === '[PATH]')).toBe(true);
    expect(status.samples.every((sample) => sample.title === undefined)).toBe(true);
    expect(status.samples.map((sample) => sample.lane)).toEqual([
      expect.stringMatching(/^\[PATH\]#goal:g_[0-9a-f]{16}$/),
      expect.stringMatching(/^\[PATH\]#proposal:p_[0-9a-f]{16}$/),
    ]);
    expect(status.samples.every((sample) => sample.goalId === undefined)).toBe(true);
    expect(status.samples.every((sample) => sample.milestoneId === undefined)).toBe(true);
    expect(encoded).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(encoded).not.toContain('\u5ba2\u6237\u7532');
    expect(encoded).not.toContain('\u041f\u0440\u043e\u0435\u043a\u0442\u044b');
    expect(encoded).not.toContain('private');
  });

  it('redacts the entire title when an unquoted absolute path has ambiguous spaces', () => {
    const titles = [
      'Inspect /Volumes/Client Data/acme/.env before release',
      String.raw`Inspect C:\Program Files\Client\secret.txt before release`,
      String.raw`Inspect \\server\share with space\launch.txt before release`,
      'Inspect /tmp/My File.txt before release',
      String.raw`Inspect C:\tmp\My File.txt before release`,
      String.raw`Inspect \\server\share\My File.txt before release`,
    ];
    const proposals = titles.map((title, index): Proposal => ({
      id: `proposal-ambiguous-path-${index}`,
      repo: '/private/workspace/ashlr-hub',
      origin: 'agent',
      kind: 'patch',
      title,
      summary: 'ambiguous path fixture',
      status: 'awaiting-host-merge',
      createdAt: '2026-07-03T00:00:00.000Z',
    }));

    const status = buildFleetLaneLocks({ goals: [], proposals, visibleQueueItems: [] });

    expect(status.samples.every((sample) => sample.title === undefined)).toBe(true);
    expect(JSON.stringify(status.samples)).not.toMatch(/Client Data|Program Files|share with space|My File/);
  });

  it('publishes only deterministic opaque handles and omits secret-or-path-ambiguous metadata', () => {
    const secret = ['sk', 'live', 'abcdefghijklmnopqrstuvwxyz'].join('_');
    const project = `/private/workspace/${secret}`;
    const goal = makeGoalRecord(project, `goal-${secret}`, 'active', 'in-progress');
    goal.milestones[0]!.id = `milestone-${secret}`;
    goal.milestones[0]!.proposalId = `proposal-${secret}`;
    goal.milestones[0]!.title = `Inspect ${secret} under /Volumes/Client Data`;
    const proposal: Proposal = {
      id: `proposal-${secret}`,
      repo: project,
      origin: 'agent',
      kind: 'patch',
      title: `Release ${secret} from /Volumes/Client Data`,
      summary: 'hostile public projection fixture',
      status: 'awaiting-host-merge',
      createdAt: '2026-07-03T00:00:00.000Z',
    };
    const input = { goals: [goal], proposals: [proposal], visibleQueueItems: [] };

    const first = buildFleetLaneLocks(input);
    const second = buildFleetLaneLocks(input);
    const encoded = JSON.stringify(first.samples);

    expect(first.samples).toHaveLength(2);
    expect(first.samples.map((sample) => sample.lane)).toEqual(second.samples.map((sample) => sample.lane));
    expect(first.samples.every((sample) => sample.repo === null)).toBe(true);
    expect(first.samples.every((sample) => sample.title === undefined)).toBe(true);
    expect(first.samples.every((sample) => /^unknown#(?:goal:g_|proposal:p_)[0-9a-f]{16}$/.test(sample.lane))).toBe(true);
    expect(first.samples[0]).toMatchObject({
      proposalId: expect.stringMatching(/^p_[0-9a-f]{16}$/),
    });
    expect(first.samples[0]).not.toHaveProperty('goalId');
    expect(first.samples[0]).not.toHaveProperty('milestoneId');
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain('Client Data');
    expect(encoded).not.toContain('goal-sk_live');
    expect(encoded).not.toContain('proposal-sk_live');
  });

  it('surfaces missing verify repo names, project kinds, and reasons', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'make-repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'Makefile'), 'build:\n\t@true\n', 'utf8');
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({ generatedAt: '2026-07-03T00:00:00.000Z', repos: [repo], items: [] }),
      'utf8',
    );

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.repos?.executionProfiles).toMatchObject({
      reposWithProjects: 1,
      reposWithVerifyCommands: 0,
      reposMissingVerifyCommands: 1,
      reposWithVerifyContracts: 0,
      reposWithValidVerifyContracts: 0,
      reposWithExplicitMergeContracts: 0,
      reposMissingExplicitMergeContracts: 1,
      missingVerifyCommands: [
        {
          repo,
          name: 'make-repo',
          projectKinds: ['make'],
          reason: 'detected make project(s), but no verify command is configured',
        },
      ],
      missingExplicitMergeContracts: [
        {
          repo,
          name: 'make-repo',
          projectKinds: ['make'],
          reason: 'missing ashlr.verify.json merge-profile contract',
        },
      ],
    });
    expect(s.nextActions?.some((action) => action.detail.includes('make-repo'))).toBe(true);
    expect(s.nextActions?.some((action) => action.id === 'add-explicit-merge-verify-contracts')).toBe(true);
    const mergeContractAction = s.nextActions?.find((action) => action.id === 'add-explicit-merge-verify-contracts');
    expect(mergeContractAction?.priority).toBe('medium');
    expect(mergeContractAction?.detail).toContain(
      'make-repo [make: missing ashlr.verify.json merge-profile contract]',
    );
    expect(mergeContractAction?.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Inspect merge contracts',
        argv: ['ashlr', 'fleet', 'status', '--json'],
        safety: 'read-only',
      }),
      expect.objectContaining({
        label: 'Edit verify contract',
        argv: ['vi', 'ashlr.verify.json'],
        cwd: repo,
        safety: 'manual',
      }),
    ]));
  });

  it('surfaces count-only scanner evidence quality separately from queue availability', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'scanner-evidence-repo');
    const observedAt = new Date().toISOString();
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(join(ashlrDir, 'backlog.json'), JSON.stringify({
      generatedAt: observedAt,
      repos: [repo],
      items: [],
      observations: [
        {
          schemaVersion: 1,
          observedAt,
          repo,
          scannerId: 'queued-autonomy',
          domain: 'local-queue',
          source: 'self',
          status: 'absent',
          reason: 'source-confirmed-empty',
        },
        {
          schemaVersion: 1,
          observedAt,
          repo,
          scannerId: 'github-issues',
          domain: 'github',
          source: 'issue',
          status: 'unavailable',
          reason: 'legacy-empty-result',
        },
      ],
    }), 'utf8');

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.scannerEvidence).toEqual({
      state: 'degraded',
      observations: 2,
      present: 0,
      absent: 1,
      unavailable: 1,
      scannerDomains: 2,
    });
    expect(formatFleetStatus(s)).toContain(
      'scan evidence: degraded (0 present, 1 absent, 1 unavailable across 2 scanner domain(s))',
    );
  });

  it('keeps scanner evidence degraded when malformed rows are filtered', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'malformed-evidence-repo');
    const observedAt = new Date().toISOString();
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    const validAbsent = {
      schemaVersion: 1,
      observedAt,
      repo,
      scannerId: 'queued-autonomy',
      domain: 'local-queue',
      source: 'self',
      status: 'absent',
      reason: 'source-confirmed-empty',
    };
    writeFileSync(join(ashlrDir, 'backlog.json'), JSON.stringify({
      generatedAt: observedAt,
      repos: [repo],
      items: [],
      observations: [validAbsent, { ...validAbsent, status: 'present', reason: 'scanner-failed' }],
    }), 'utf8');

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.scannerEvidence).toMatchObject({
      state: 'degraded',
      observations: 1,
      absent: 1,
      unavailable: 0,
    });
  });

  it('reports a wholly malformed observation envelope as degraded, not unknown', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'all-malformed-evidence-repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(join(ashlrDir, 'backlog.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      repos: [repo],
      items: [],
      observations: [{ schemaVersion: 1, status: 'absent', reason: 'scanner-failed' }],
    }), 'utf8');

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.scannerEvidence).toMatchObject({
      state: 'degraded',
      observations: 0,
      present: 0,
      absent: 0,
      unavailable: 0,
    });
  });

  it('separates inferred verify commands from explicit merge-grade contracts', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const inferredRepo = join(harness.getTmpHome(), 'inferred-repo');
    const contractRepo = join(harness.getTmpHome(), 'contract-repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(inferredRepo, { recursive: true });
    mkdirSync(contractRepo, { recursive: true });
    writeFileSync(
      join(inferredRepo, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
      'utf8',
    );
    writeFileSync(
      join(contractRepo, 'ashlr.verify.json'),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'replace-detected',
        commands: [
          {
            id: 'merge-test',
            kind: 'test',
            cmd: ['npm', 'run', 'test'],
            required: true,
            profiles: ['merge'],
          },
        ],
      }),
      'utf8',
    );
    execFileSync('git', ['init', '--initial-branch=main', contractRepo], { stdio: 'pipe' });
    git(contractRepo, ['config', 'user.email', 'status-test@ashlr.test']);
    git(contractRepo, ['config', 'user.name', 'Status Test']);
    git(contractRepo, ['add', 'ashlr.verify.json']);
    git(contractRepo, ['commit', '-m', 'add verifier contract']);
    writeEnrollmentFixture(harness.getTmpHome(), [inferredRepo, contractRepo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({ generatedAt: '2026-07-03T00:00:00.000Z', repos: [inferredRepo, contractRepo], items: [] }),
      'utf8',
    );

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.repos?.executionProfiles).toMatchObject({
      reposWithVerifyCommands: 2,
      reposMissingVerifyCommands: 0,
      reposWithVerifyContracts: 1,
      reposWithValidVerifyContracts: 1,
      reposWithExplicitMergeContracts: 1,
      reposMissingExplicitMergeContracts: 1,
      missingExplicitMergeContracts: [
        {
          repo: inferredRepo,
          name: 'inferred-repo',
          projectKinds: ['node'],
          reason: 'missing ashlr.verify.json merge-profile contract',
        },
      ],
    });
  });

  it('does not count an untracked merge contract as fleet-portable verification', async () => {
    const ashlrDir = join(harness.getTmpHome(), '.ashlr');
    const repo = join(harness.getTmpHome(), 'untracked-contract-repo');
    mkdirSync(ashlrDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '--initial-branch=main', repo], { stdio: 'pipe' });
    git(repo, ['config', 'user.email', 'status-test@ashlr.test']);
    git(repo, ['config', 'user.name', 'Status Test']);
    writeFileSync(join(repo, 'README.md'), '# verifier\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'base']);
    writeFileSync(join(repo, 'ashlr.verify.json'), JSON.stringify({
      schemaVersion: 1,
      mode: 'replace-detected',
      commands: [{ id: 'merge-test', kind: 'test', cmd: ['npm', 'test'], required: true, profiles: ['merge'] }],
    }), 'utf8');
    writeEnrollmentFixture(harness.getTmpHome(), [repo]);
    writeFileSync(
      join(ashlrDir, 'backlog.json'),
      JSON.stringify({ generatedAt: '2026-07-03T00:00:00.000Z', repos: [repo], items: [] }),
      'utf8',
    );

    const status = await buildFleetStatus(baseConfig());

    expect(status.queue.repos?.executionProfiles).toMatchObject({
      reposWithVerifyContracts: 1,
      reposWithValidVerifyContracts: 1,
      reposWithExplicitMergeContracts: 0,
      reposMissingExplicitMergeContracts: 1,
      missingExplicitMergeContracts: [expect.objectContaining({
        repo,
        reason: 'ashlr.verify.json is untracked; merge contract must be tracked-clean',
      })],
    });
  });

  it('does not suggest building backlog when all visible items are cooling', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const items = [
      makeBacklogItem(repo, 'repo:goal:cooling-one', 'Cooling one', 9),
      makeBacklogItem(repo, 'repo:goal:cooling-two', 'Cooling two', 5),
    ];
    const cfg = withFoundry({
      autoMerge: {
        enabled: true,
        trustBasis: 'verification',
      },
    });
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, items);
    recordOutcome('repo:goal:cooling-one', 'empty', new Date().toISOString());
    recordOutcome('repo:goal:cooling-two', 'judged-review', new Date().toISOString());

    const s = await buildFleetStatus(cfg);

    expect(s.queue.backlogItems).toBe(2);
    expect(s.queue.eligibleBacklogItems).toBe(0);
    expect(s.queue.cooldownItems).toBe(2);
    expect(s.queue.pendingItems).toBe(0);
    expect(s.queue.nextEligibleAt).toMatch(/T/);
    expect(s.queue.next).toBeUndefined();
    expect(s.nextActions?.map((action) => action.id)).not.toContain('build-backlog');
    expect(s.nextActions?.[0]).toMatchObject({
      id: 'cooldown-gated-backlog',
      priority: 'medium',
      label: 'Review cooldown gate',
    });
    expect(s.nextActions).toContainEqual(expect.objectContaining({
      id: 'wait-for-backlog-eligibility',
      detail: expect.stringContaining('next eligible at'),
    }));
    expect(s.autonomyEffectiveness).toMatchObject({
      phase: 'cooldown-gated',
      bottleneck: 'cooldown',
      counts: {
        backlogItems: 2,
        eligibleBacklogItems: 0,
        cooldownItems: 2,
      },
    });
    expect(s.autonomyEffectiveness?.summary).toContain('Next eligible at');
    expect(s.autonomousShipReadiness).toMatchObject({
      verdict: 'degraded',
      topBlocker: {
        id: 'backlog-cooldown-gated',
        source: 'queue',
      },
      primaryAction: {
        id: 'cooldown-gated-backlog',
      },
    });
  });

  it('projects ordinary work while retaining route-blocked generated work as visible inventory', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const ordinary = makeBacklogItem(repo, 'repo:goal:ordinary', 'Ordinary work', 5);
    const active = makeTrustedProposalRepairItem(repo);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [ordinary, active]);

    expect(generatedRepairDispatchState(ordinary)).toEqual({
      applies: false,
      state: 'not-applicable',
      dispatchable: true,
    });
    expect(generatedRepairDispatchState(active)).toEqual({
      applies: true,
      state: 'active',
      dispatchable: true,
      disposition: 'active',
    });

    writeRunningDaemon(harness.getTmpHome());
    const status = await buildFleetStatus(baseConfig());
    expect(status.queue).toMatchObject({
      backlogItems: 2,
      eligibleBacklogItems: 1,
      cooldownItems: 0,
      pendingItems: 0,
      repairRouteBlockedItems: 1,
    });
    expect(status.queue.repairControlBlockedItems).toBeUndefined();
    expect(status.queue.next?.map((item) => item.id)).toEqual([ordinary.id]);
    expect(status.queue.generatedRepairRoutes).toEqual({
      scope: 'eligible-claim-candidates',
      authority: 'observation-only',
      trustedItems: 1,
      feasibleItems: 0,
      unavailableItems: 1,
      requiresAlternativeItems: 0,
      byReason: [{ reason: 'editing-backend-unavailable', count: 1 }],
      blockedItems: [{ itemId: active.id, reason: 'editing-backend-unavailable' }],
    });
    const actionIds = status.nextActions?.map((action) => action.id) ?? [];
    expect(actionIds.indexOf('build-backlog')).toBeGreaterThanOrEqual(0);
    expect(actionIds.indexOf('build-backlog')).toBeLessThan(actionIds.indexOf('restore-repair-routes'));
  });

  it('projects a fresh trusted ordinary repair through deterministic frontier capacity', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const repair = makeTrustedProposalRepairItem(repo);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair]);
    writeRunningDaemon(harness.getTmpHome());

    const status = await buildFleetStatus(withRoutableFrontierAndMid());

    expect(status.queue).toMatchObject({
      backlogItems: 1,
      eligibleBacklogItems: 1,
      generatedRepairRoutes: {
        trustedItems: 1,
        feasibleItems: 1,
        unavailableItems: 0,
        requiresAlternativeItems: 0,
        byReason: [{ reason: 'feasible', count: 1 }],
      },
    });
    expect(status.queue.repairRouteBlockedItems).toBeUndefined();
    expect(status.queue.generatedRepairRoutes?.blockedItems).toBeUndefined();
    expect(status.queue.next?.map((item) => item.id)).toEqual([repair.id]);
  });

  it('pairs and sorts bounded row-level evidence for route-infeasible trusted repairs', async () => {
    const repo = join(harness.getTmpHome(), 'repo-sensitive-path');
    const editingBlocked = {
      ...makeTrustedProposalRepairItem(repo, 'repo:proposal-repair:ffffffffffff'),
      title: 'Proposal repair: sensitive-title-evidence',
      detail:
        'Proposal repair: sensitive-detail-evidence.\n' +
        'Proposal: sensitive-goal-evidence\n' +
        'Original work item: repo:goal:sensitive\n' +
        'Produce a fresh complete fix and verify it.',
    };
    const provenanceBlocked = {
      ...makeTrustedProposalRepairItem(repo, 'repo:proposal-repair:aaaaaaaaaaaa'),
      title: 'Proposal repair: second-sensitive-title-evidence',
      detail:
        'Proposal repair: second-sensitive-detail-evidence.\n' +
        'Proposal: second-sensitive-goal-evidence\n' +
        'Original work item: repo:goal:second-sensitive\n' +
        'Produce a fresh complete fix and verify it.',
    };
    writeBacklogSnapshot(harness.getTmpHome(), repo, [editingBlocked, provenanceBlocked]);
    writeRunningDaemon(harness.getTmpHome());
    const inspection = vi.spyOn(fleetRouter, 'inspectGeneratedRepairRouteFeasibility')
      .mockImplementation((item) => ({
        feasible: false,
        requiredTier: null,
        requiresAlternative: false,
        backend: null,
        reason: item.id === provenanceBlocked.id
          ? 'provenance-unavailable'
          : 'editing-backend-unavailable',
      }));

    try {
      const status = await buildFleetStatus(baseConfig());
      const routes = status.queue.generatedRepairRoutes;

      expect(status.queue.repairRouteBlockedItems).toBe(2);
      expect(status.queue.repairControlBlockedItems).toBeUndefined();
      expect(routes?.blockedItems).toEqual([
        { itemId: provenanceBlocked.id, reason: 'provenance-unavailable' },
        { itemId: editingBlocked.id, reason: 'editing-backend-unavailable' },
      ]);
      expect(routes?.blockedItems).toHaveLength(status.queue.repairRouteBlockedItems!);
      expect(routes?.blockedItems?.every((row) => row.reason !== 'feasible')).toBe(true);
      expect(routes?.blockedItems?.map((row) => Object.keys(row).sort())).toEqual([
        ['itemId', 'reason'],
        ['itemId', 'reason'],
      ]);
      const evidence = JSON.stringify(routes?.blockedItems);
      for (const raw of [
        repo,
        editingBlocked.title,
        editingBlocked.detail,
        provenanceBlocked.title,
        provenanceBlocked.detail,
        'sensitive-title-evidence',
        'sensitive-detail-evidence',
        'sensitive-goal-evidence',
        'local-coder',
        'mid',
        'lifecycle',
      ]) {
        expect(evidence).not.toContain(raw);
      }
    } finally {
      inspection.mockRestore();
    }
  });

  it('records bounded inspection-unavailable row evidence when route inspection fails', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const repair = makeTrustedProposalRepairItem(repo);
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair]);
    writeRunningDaemon(harness.getTmpHome());
    const inspection = vi.spyOn(fleetRouter, 'inspectGeneratedRepairRouteFeasibility')
      .mockImplementation(() => { throw new Error('sensitive inspection failure'); });

    try {
      const status = await buildFleetStatus(withRoutableFrontierAndMid());

      expect(status.queue.repairRouteBlockedItems).toBe(1);
      expect(status.queue.generatedRepairRoutes?.blockedItems).toEqual([
        { itemId: repair.id, reason: 'inspection-unavailable' },
      ]);
      expect(status.queue.generatedRepairRoutes?.blockedItems).toHaveLength(
        status.queue.repairRouteBlockedItems!,
      );
      expect(JSON.stringify(status.queue.generatedRepairRoutes?.blockedItems))
        .not.toContain('sensitive inspection failure');
    } finally {
      inspection.mockRestore();
    }
  });

  it('caps route-block rows, reports omissions, and hashes oversized item ids', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const repairs = Array.from({ length: 52 }, (_, index) => {
      const prefix = index === 0 ? 'r'.repeat(220) : 'zrepo';
      return makeTrustedProposalRepairItem(
        repo,
        `${prefix}:proposal-repair:${index.toString(16).padStart(12, '0')}`,
      );
    });
    writeBacklogSnapshot(harness.getTmpHome(), repo, repairs);
    writeRunningDaemon(harness.getTmpHome());

    const status = await buildFleetStatus(baseConfig());
    const routes = status.queue.generatedRepairRoutes;

    expect(status.queue.repairRouteBlockedItems).toBe(52);
    expect(routes?.blockedItems).toHaveLength(50);
    expect(routes?.blockedItemsOmitted).toBe(2);
    expect((routes?.blockedItems?.length ?? 0) + (routes?.blockedItemsOmitted ?? 0)).toBe(
      status.queue.repairRouteBlockedItems,
    );
    expect(routes?.blockedItems?.every((row) => row.itemId.length <= 160)).toBe(true);
    expect(routes?.blockedItems?.some((row) => /^sha256:[a-f0-9]{64}$/.test(row.itemId))).toBe(true);
  });

  it('withholds trusted repairs when proposal repair dispatch is disabled', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const repair = makeTrustedProposalRepairItem(repo);
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair]);

    const status = await buildFleetStatus(withRoutableMid({ proposalRepair: false }));

    expect(status.queue).toMatchObject({
      backlogItems: 1,
      eligibleBacklogItems: 0,
      repairControlBlockedItems: 1,
    });
    expect(status.queue.next).toBeUndefined();
    expect(status.queue.repairRouteBlockedItems).toBeUndefined();
  });

  it('withholds trusted repairs in filesystem shared-queue mode', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const repair = makeTrustedProposalRepairItem(repo);
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [repair]);
    const cfg = withRoutableMid();
    cfg.fleet = { sharedQueue: { mode: 'filesystem', path: join(harness.getTmpHome(), 'shared-queue') } };

    const status = await buildFleetStatus(cfg);

    expect(status.queue).toMatchObject({
      backlogItems: 1,
      eligibleBacklogItems: 0,
      repairControlBlockedItems: 1,
    });
    expect(status.queue.next).toBeUndefined();
    expect(status.queue.repairRouteBlockedItems).toBeUndefined();
  });

  it('does not create lifecycle storage or a failure marker while building status', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const fleetDir = join(harness.getTmpHome(), '.ashlr', 'fleet');
    const lifecyclePath = join(fleetDir, 'generated-repair-lifecycle.json');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [makeTrustedProposalRepairItem(repo)]);
    expect(existsSync(fleetDir)).toBe(false);

    const status = await buildFleetStatus(baseConfig());

    expect(status.queue.eligibleBacklogItems).toBe(0);
    expect(status.queue.repairRouteBlockedItems).toBe(1);
    expect(status.queue.next).toBeUndefined();
    expect(status.queue.generatedRepairRoutes).toMatchObject({
      authority: 'observation-only',
      trustedItems: 1,
      unavailableItems: 1,
    });
    expect(existsSync(fleetDir)).toBe(false);
    expect(existsSync(lifecyclePath)).toBe(false);
    expect(existsSync(`${lifecyclePath}.failed`)).toBe(false);
  });

  it('retains an active retry with no configured editing alternative without advertising it as eligible', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const retry = makeTrustedProposalRepairItem(repo, 'repo:proposal-repair:dddddddddddd');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [retry]);
    writeRunningDaemon(harness.getTmpHome());
    if (process.platform === 'win32') {
      const fleetDir = join(harness.getTmpHome(), '.ashlr', 'fleet');
      mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
      const assurance = assurePrivateStoragePath(
        fleetDir,
        'directory',
        'secure-created',
        { anchorPath: harness.getTmpHome() },
      );
      expect(assurance.ok, assurance.reason).toBe(true);
    }
    const recorded = recordGeneratedRepairLifecycle(retry, {
      kind: 'empty-diff',
      attemptId: 'attempt-12345678-1234-4123-8123-123456789abc',
      backend: 'local-coder',
      tier: 'mid',
    });
    expect(recorded.available).toBe(true);
    expect(recorded.recorded).toBe(true);

    const status = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
    }));

    expect(status.queue.eligibleBacklogItems).toBe(0);
    expect(status.queue.repairRouteBlockedItems).toBe(1);
    expect(status.queue.next).toBeUndefined();
    expect(status.queue.generatedRepairRoutes).toEqual({
      scope: 'eligible-claim-candidates',
      authority: 'observation-only',
      trustedItems: 1,
      feasibleItems: 0,
      unavailableItems: 1,
      requiresAlternativeItems: 1,
      byReason: [{ reason: 'editing-backend-unavailable', count: 1 }],
      blockedItems: [{ itemId: retry.id, reason: 'editing-backend-unavailable' }],
    });
    expect(status.autonomyEffectiveness).toMatchObject({
      phase: 'route-gated',
      bottleneck: 'routing',
      counts: { repairRouteBlockedItems: 1 },
    });
    expect(status.nextActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'restore-repair-routes' }),
    ]));
    expect(status.autonomousShipReadiness?.topBlocker).toMatchObject({
      id: 'repair-route-unavailable',
      source: 'queue',
    });
  });

  it('does not chmod an existing lifecycle directory while building status', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const fleetDir = join(harness.getTmpHome(), '.ashlr', 'fleet');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [makeTrustedProposalRepairItem(repo)]);
    mkdirSync(fleetDir, { recursive: true, mode: 0o750 });
    if (process.platform !== 'win32') chmodSync(fleetDir, 0o750);
    const beforeMode = statSync(fleetDir).mode & 0o777;

    await buildFleetStatus(baseConfig());

    expect(statSync(fleetDir).mode & 0o777).toBe(beforeMode);
    expect(existsSync(join(fleetDir, 'generated-repair-lifecycle.json.failed'))).toBe(false);
  });

  it('keeps lifecycle-unavailable generated repairs visible but ineligible', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const ordinary = makeBacklogItem(repo, 'repo:goal:ordinary', 'Ordinary work', 5);
    const unavailable = {
      ...makeTrustedProposalRepairItem(repo, 'repo:proposal-repair:bbbbbbbbbbbb'),
      repairHandoffId: 'a'.repeat(64),
      repairGenerationId: 'b'.repeat(64),
    };
    writeBacklogSnapshot(harness.getTmpHome(), repo, [unavailable, ordinary]);

    expect(generatedRepairDispatchState(unavailable)).toEqual({
      applies: true,
      state: 'lifecycle-unavailable',
      dispatchable: false,
    });

    const status = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
    }));
    expect(status.queue).toMatchObject({
      backlogItems: 2,
      eligibleBacklogItems: 1,
      cooldownItems: 0,
      pendingItems: 0,
      repairControlBlockedItems: 1,
      repairLifecycleUnavailableItems: 1,
    });
    expect(status.queue.next?.map((item) => item.id)).toEqual([ordinary.id]);
    expect(status.queue.generatedRepairRoutes).toBeUndefined();
  });

  it('fails closed for an untrusted repair-shaped queue row', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const malformed = makeTrustedProposalRepairItem(repo, 'repo:manual-repair');
    writeBacklogSnapshot(harness.getTmpHome(), repo, [malformed]);
    writeRunningDaemon(harness.getTmpHome());

    expect(generatedRepairDispatchState(malformed)).toEqual({
      applies: true,
      state: 'lifecycle-unavailable',
      dispatchable: false,
    });
    const status = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
    }));
    expect(status.queue).toMatchObject({
      backlogItems: 1,
      eligibleBacklogItems: 0,
      repairControlBlockedItems: 1,
      repairLifecycleUnavailableItems: 1,
    });
    expect(status.nextActions).toContainEqual(expect.objectContaining({
      id: 'inspect-repair-lifecycle-control',
    }));
    expect(status.autonomousShipReadiness?.topBlocker?.id).toBe('repair-lifecycle-control-blocked');
  });

  it('keeps quarantined generated repairs visible but terminal and ineligible', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const quarantined = makeTrustedDiagnosticResliceItem(repo, 'cccccccccccc');
    recordDiagnosticEmpty(
      quarantined,
      'attempt-22345678-1234-4123-8123-123456789abc',
      'local-coder',
      1,
    );
    const secondDiagnostic = recordDiagnosticEmpty(
      quarantined,
      'attempt-32345678-1234-4123-8123-123456789abc',
      'kimi',
      2,
    );
    expect(secondDiagnostic).toMatchObject({ disposition: 'quarantined' });
    writeBacklogSnapshot(harness.getTmpHome(), repo, [quarantined]);
    writeRunningDaemon(harness.getTmpHome());

    expect(generatedRepairDispatchState(quarantined)).toEqual({
      applies: true,
      state: 'terminal',
      dispatchable: false,
      disposition: 'quarantined',
    });

    const status = await buildFleetStatus(withFoundry({
      autoMerge: { enabled: true, trustBasis: 'verification' },
    }));
    expect(status.queue).toMatchObject({
      backlogItems: 1,
      eligibleBacklogItems: 0,
      cooldownItems: 0,
      pendingItems: 0,
      repairControlBlockedItems: 1,
      repairTerminalItems: 1,
      repairQuarantinedItems: 1,
    });
    expect(status.queue.next).toBeUndefined();
    expect(status.queue.generatedRepairRoutes).toBeUndefined();
    expect(status.nextActions).toContainEqual(expect.objectContaining({
      id: 'inspect-repair-lifecycle-control',
    }));
    expect(status.autonomousShipReadiness?.topBlocker?.id).toBe('repair-lifecycle-control-blocked');
  });

  it('does not suggest building backlog when visible items already have pending proposals', async () => {
    const repo = join(harness.getTmpHome(), 'repo');
    const item = makeBacklogItem(repo, 'repo:goal:pending', 'Pending proposal work', 7);
    writeRunningDaemon(harness.getTmpHome());
    writeBacklogSnapshot(harness.getTmpHome(), repo, [item]);
    createProposal(
      {
        repo,
        origin: 'agent',
        kind: 'patch',
        title: 'Proposal for pending queue work',
        summary: 'This pending proposal covers the queued item without repeating its id.',
        diff: docsDiff('pending'),
        workItemId: item.id,
      },
      baseConfig(),
    );

    const s = await buildFleetStatus(baseConfig());

    expect(s.queue.backlogItems).toBe(1);
    expect(s.queue.eligibleBacklogItems).toBe(0);
    expect(s.queue.cooldownItems).toBe(0);
    expect(s.queue.pendingItems).toBe(1);
    expect(s.queue.next).toBeUndefined();
    expect(s.nextActions?.map((action) => action.id)).not.toContain('build-backlog');
    expect(s.nextActions).toContainEqual(expect.objectContaining({
      id: 'wait-for-backlog-eligibility',
      detail: expect.stringContaining('0 cooling, 1 pending'),
    }));
  });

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

});

// ---------------------------------------------------------------------------
// Lane locks
// ---------------------------------------------------------------------------

describe('buildFleetLaneLocks — pure derived lane status', () => {
  it('skips a linked milestone whose applied proposal has passing verification', () => {
    const home = mkdtempSync(join(tmpdir(), 'ashlr-m49-lane-'));
    const previousHome = process.env.HOME;
    const previousAshlrHome = process.env.ASHLR_HOME;
    try {
      process.env.HOME = home;
      process.env.ASHLR_HOME = join(home, '.ashlr');
      const proposal = seedAuthenticatedRealizedProposal(
        home,
        'prop-verified',
        '2026-07-03T01:00:00.000Z',
        '2026-07-03T00:00:00.000Z',
      );
      const repo = proposal.repo!;
      const goal = makeGoalRecord(repo, 'goal-verified', 'active', 'proposed');
      goal.milestones[0]!.proposalId = proposal.id;

      const status = buildFleetLaneLocks({
        generatedAt: '2026-07-03T12:00:00.000Z',
        goals: [goal],
        proposals: [proposal],
        visibleQueueItems: [
          makeBacklogItem(repo, `goal:${goal.id}:${goal.milestones[0]!.id}`, 'Advance verified goal', 5, 'goal'),
        ],
      });

      expect(status).toMatchObject({
        active: 0,
        staleInProgress: 0,
        unverifiedApplied: 0,
        lockedVisibleItems: 0,
        samples: [],
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
      else process.env.ASHLR_HOME = previousAshlrHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps old unverified applied proposals visible when they are linked from a goal', () => {
    const repo = '/tmp/repo-lanes';
    const goal = makeGoalRecord(repo, 'goal-linked-old', 'active', 'blocked');
    goal.milestones[0]!.proposalId = 'prop-old';
    goal.milestones.push({
      id: `${goal.id}-m1`,
      title: 'Next milestone',
      detail: 'next',
      order: 1,
      status: 'pending',
      specId: null,
      swarmId: null,
      proposalId: null,
      createdAt: '2026-07-20T00:00:00.000Z',
      updatedAt: '2026-07-20T00:00:00.000Z',
    });

    const status = buildFleetLaneLocks({
      generatedAt: '2026-07-20T12:00:00.000Z',
      goals: [goal],
      proposals: [{
        id: 'prop-old',
        repo,
        origin: 'agent',
        kind: 'patch',
        title: 'Old unverified applied',
        summary: 'metadata only',
        status: 'applied',
        createdAt: '2026-07-03T00:00:00.000Z',
      }],
      visibleQueueItems: [],
    });

    expect(status.unverifiedApplied).toBe(1);
    expect(status.samples).toContainEqual(expect.objectContaining({
      reason: 'unverified-applied',
      proposalId: expect.stringMatching(/^p_[0-9a-f]{16}$/),
    }));
  });
});

// ---------------------------------------------------------------------------
// Pure formatter
// ---------------------------------------------------------------------------

describe('skill corpus readiness projection', () => {
  const quality = (
    badge: FleetReadinessSourceQuality['badge'],
  ): FleetReadinessSourceQuality => ({
    badge,
    label: badge,
    empty: badge === 'healthy-zero',
    sourcePresent: true,
    detail: 'metadata-only corpus diagnostic',
  });

  it('maps an absent corpus to an honest missing source', async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), 'ashlr-m49-skill-corpus-'));
    const status = await withTemporaryEnv(
      { ASHLR_HOME: join(isolatedHome, '.ashlr') },
      () => buildFleetStatus(baseConfig()),
    );
    rmSync(isolatedHome, { recursive: true, force: true });

    expect(status.skillCorpusReadiness).toMatchObject({
      version: 1,
      mode: 'shadow',
      corpus: {
        state: 'no-cards',
        sourceQuality: {
          badge: 'missing-source',
          empty: true,
          sourcePresent: false,
        },
      },
      eligibleSignedCards: 'none',
      selectedObservations: 'none',
      learning: {
        state: 'blocked-no-cards',
        minimumObservedTrajectories: 3,
        sampleState: 'none',
      },
    });
    expect(status.skillCorpusReadiness?.learning).not.toHaveProperty('observedTrajectoryCoverage');
  });

  it('quarantines conflicting latest signed revisions as a degraded corpus', async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), 'ashlr-m49-skill-conflict-'));
    try {
      await withTemporaryEnv({ ASHLR_HOME: join(isolatedHome, '.ashlr') }, async () => {
        const makeCard = (name: string) => attestSkillCard(sanitizeSkillCard({
          schemaVersion: 1,
          skillId: 'skill.conflicting-latest',
          revision: 1,
          ts: '2026-07-10T12:00:00.000Z',
          name,
          summary: 'Metadata-only conflicting revision fixture.',
          status: 'verified',
          source: 'verified-proposal',
          taskKinds: ['typescript-change'],
          commandKinds: ['test'],
          verification: {
            passed: true,
            verifiedAt: '2026-07-10T11:59:00.000Z',
            commandKinds: ['test'],
            diffHash: 'a'.repeat(64),
            evidenceCount: 1,
          },
          proposalId: 'proposal-skill-conflict',
          learningEpoch: '2026-07-10',
        }));
        const first = makeCard('First signed payload');
        const second = makeCard('Second signed payload');
        expect(first).not.toBeNull();
        expect(second).not.toBeNull();
        recordSkillCard([first!, second!]);

        const status = await buildFleetStatus(baseConfig());
        expect(status.skillCorpusReadiness).toMatchObject({
          corpus: {
            state: 'degraded',
            sourceQuality: {
              badge: 'degraded-source',
              sourcePresent: true,
            },
          },
          eligibleSignedCards: 'none',
          learning: { state: 'blocked-corpus-degraded' },
        });
        expect(status.skillCorpusReadiness?.corpus.sourceQuality.detail).toContain('conflicting current revisions');
      });
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'degraded corpus takes precedence',
      corpusState: 'degraded' as const,
      sourceQuality: quality('degraded-source'),
      eligibleSignedCards: 'available' as const,
      observation: { sampleState: 'observed' as const, observedTrajectoryCoverage: { count: 3, rate: 1 } },
      expected: 'blocked-corpus-degraded',
    },
    {
      name: 'empty corpus blocks learning',
      corpusState: 'no-cards' as const,
      sourceQuality: quality('healthy-zero'),
      eligibleSignedCards: 'none' as const,
      observation: { sampleState: 'none' as const },
      expected: 'blocked-no-cards',
    },
    {
      name: 'ineligible corpus awaits verified cards',
      corpusState: 'ready' as const,
      sourceQuality: quality('healthy-source'),
      eligibleSignedCards: 'none' as const,
      observation: { sampleState: 'none' as const },
      expected: 'awaiting-eligible-cards',
    },
    {
      name: 'eligible corpus awaits selection',
      corpusState: 'ready' as const,
      sourceQuality: quality('healthy-source'),
      eligibleSignedCards: 'available' as const,
      observation: { sampleState: 'none' as const },
      expected: 'awaiting-selection',
    },
    {
      name: 'private sample remains gated',
      corpusState: 'ready' as const,
      sourceQuality: quality('healthy-source'),
      eligibleSignedCards: 'available' as const,
      observation: { sampleState: 'insufficient-sample' as const },
      expected: 'k-gated',
    },
    {
      name: 'threshold sample becomes observable',
      corpusState: 'ready' as const,
      sourceQuality: quality('healthy-source'),
      eligibleSignedCards: 'available' as const,
      observation: { sampleState: 'observed' as const, observedTrajectoryCoverage: { count: 3, rate: 0.75 } },
      expected: 'observable',
    },
  ])('$name', ({ corpusState, sourceQuality, eligibleSignedCards, observation, expected }) => {
    const result = buildSkillCorpusReadiness({
      corpusState,
      corpusSourceQuality: sourceQuality,
      eligibleSignedCards,
      skillObservation: observation,
    });

    expect(result.learning.state).toBe(expected);
    expect(result.learning.minimumObservedTrajectories).toBe(3);
    expect(result.corpus.sourceQuality).toBe(sourceQuality);
    if (observation.sampleState === 'observed') {
      expect(result.learning.observedTrajectoryCoverage).toEqual(observation.observedTrajectoryCoverage);
    } else {
      expect(result.learning).not.toHaveProperty('observedTrajectoryCoverage');
    }
  });

  it('withholds exact sub-threshold observations in CLI output', () => {
    const skillCorpusReadiness = buildSkillCorpusReadiness({
      corpusState: 'ready',
      corpusSourceQuality: quality('healthy-source'),
      eligibleSignedCards: 'available',
      skillObservation: { sampleState: 'insufficient-sample' },
    });
    const out = formatFleetStatus({
      generatedAt: '2026-07-10T13:00:00.000Z',
      daemon: { running: true, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      skillCorpusReadiness,
      killed: false,
    });

    expect(out).toContain('Skill corpus:');
    expect(out).toContain('corpus:       ready (healthy-source)');
    expect(out).toContain('eligible:     available');
    expect(out).toContain('observations: present');
    expect(out).toContain('learning:     k-gated (<3 trajectories; exact counts withheld)');
    expect(out).not.toMatch(/observations:.*\d/);
    expect(out).not.toContain('(0%)');
  });

  it('blocks learning categorically when the observation source is degraded', () => {
    const result = buildSkillCorpusReadiness({
      corpusState: 'ready',
      corpusSourceQuality: quality('healthy-source'),
      eligibleSignedCards: 'available',
      skillObservation: { eventState: 'present', sampleState: 'none' },
      observationState: 'degraded',
    });

    expect(result).toMatchObject({
      selectedObservations: 'degraded',
      learning: {
        state: 'blocked-observation-degraded',
        sampleState: 'unavailable',
      },
    });
    expect(result.learning).not.toHaveProperty('observedTrajectoryCoverage');
  });

  it('keeps legacy FleetStatus formatter inputs compatible', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-07-10T13:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    });

    expect(out).not.toContain('Skill corpus:');
  });
});

describe('formatFleetStatus — pure formatter (M49)', () => {
  const healthyDispatchProductionSource: NonNullable<FleetStatus['dispatchProductionSource']> = {
    sourceState: 'healthy', sourcePresent: true, complete: true, stopReasons: [],
    filesRead: 1, datedFilesRead: 1, looseFilesRead: 0, bytesRead: 1024,
    rowsScanned: 1, invalidRows: 0, unreadableFiles: 0,
  };

  it('shows signed stable-window feedback without presenting it as learning credit', () => {
    const base = {
      generatedAt: '2026-09-28T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 2 },
      merges: { recent: 0 },
      killed: false,
    };
    const source: NonNullable<FleetStatus['postMergeSource']> = {
      sourceState: 'healthy', sourcePresent: true, complete: true,
      stopReasons: [], filesRead: 2, bytesRead: 512, rowsScanned: 3,
      invalidRows: 0, unreadableFiles: 0,
    };
    const cohort: NonNullable<FleetStatus['postMergeCohort']> = {
      policyEligible: false, denominatorComplete: false, adverseObservations: 1,
      stability: {
        completeCohorts: 2, releasedWitnesses: 2, distinctRepoDigests: 1,
        latestCompletedAt: '2026-09-27T12:00:00.000Z',
      },
    };
    const healthy = formatFleetStatus({ ...base, postMergeSource: source, postMergeCohort: cohort });
    expect(healthy).toContain('Post-merge feedback (observation only):');
    expect(healthy).toContain('2 stable-window witness(es) across 1 repo(s); 1 adverse observation(s)');
    expect(healthy).toContain('accepted-work credit unavailable; denominator and policy release incomplete');

    const degraded = formatFleetStatus({
      ...base,
      postMergeSource: { ...source, sourceState: 'degraded', complete: false, stopReasons: ['invalid-row'] },
      postMergeCohort: cohort,
    });
    expect(degraded).toContain('outcomes:  unknown');
    expect(degraded).toContain('stopped:   invalid-row');
    expect(degraded).not.toContain('2 stable-window witness(es)');
  });

  it('renders compact build identity and omits it for legacy snapshots', () => {
    const base = {
      generatedAt: '2026-07-11T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    };
    const current = formatFleetStatus({
      ...base,
      buildIdentity: {
        schemaVersion: 1,
        packageVersion: '3.1.0',
        revision: 'abcdef0123456789abcdef0123456789abcdef01',
        dirty: true,
        provenance: 'git',
      },
    });

    expect(current).toContain('Build: 3.1.0 @ abcdef012345 (dirty)');
    expect(formatFleetStatus(base)).not.toContain('Build:');
  });

  it('renders repair handoff rollout status and omits it for legacy snapshots', () => {
    const base = {
      generatedAt: '2026-07-11T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    };

    const currentRollout = {
      summaryAvailable: true,
      writerEnabled: true,
      phase: 'mixed-healthy' as const,
      sourceState: 'healthy' as const,
      v1Authorities: 7,
      v2Authorities: 3,
      v1PhysicalRows: 7,
      v2PhysicalRows: 3,
      aliasFamilies: 2,
      latestV2At: '2026-07-11T00:00:00.000Z',
      authorityDigest: 'a'.repeat(64),
      projectionObserved: false,
      projectionTickAt: null,
      invalidRows: 0,
      conflictingIds: 0,
      limitExceeded: false,
      eligibleOrdinaryItems: 4,
      action: 'observe-projection' as const,
    };
    const current = formatFleetStatus({
      ...base,
      repairHandoffRollout: currentRollout,
    });
    expect(current).toContain(
      'Repair handoff: phase=mixed-healthy, writer=configured/effective, authorities v1/v2=7/3, ' +
        'current activation=unknown, aliases=2, ordinary eligible=4, action=observe-projection',
    );

    const failClosed = formatFleetStatus({
      ...base,
      repairHandoffRollout: {
        ...currentRollout,
        writerConfigured: false,
        writerEnabled: false,
        writerEffective: false,
        phase: 'reader-only',
        eligibleOrdinaryItems: 0,
        action: 'wait-ordinary-parent',
      },
    });
    expect(failClosed).toContain(
      'writer=off/inactive, authorities v1/v2=7/3, current activation=unknown, aliases=2, ordinary eligible=0, ' +
        'action=wait-ordinary-parent',
    );

    const legacy = formatFleetStatus(base);
    expect(legacy).not.toContain('Repair handoff:');
  });

  it('labels unhealthy workspace sources and qualifies observed zero values', () => {
    const base = {
      generatedAt: '2026-07-11T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    };
    const workspace = {
      generatedAt: base.generatedAt,
      windowHours: 24,
      eventCount: 0,
      latestAt: null,
      activeMachines: [],
      spendUsd: 0,
      proposalEvents: 0,
      noProposalEvents: 0,
      diagnosticNoProposalEvents: 0,
      policySuppressedEvents: 0,
      diagnosticProposalRate: 0,
      repoEventCount: 0,
      repoDistinctCount: 0,
      topRepoCount: 0,
      attention: [],
      byAction: [],
      byOutcome: [],
      byRepo: [],
      byBackend: [],
      entropy: { action: 0, outcome: 0, repo: 0 },
      recentActions: [],
    };

    const degraded = formatFleetStatus({
      ...base,
      workspace: {
        ...workspace,
        sourceQuality: {
          sourceState: 'degraded', sourcePresent: true, complete: false,
          stopReasons: ['byte-limit'], filesRead: 1, bytesRead: 1024,
          rowsScanned: 0, invalidRows: 0, unreadableFiles: 0,
        },
      },
    });
    expect(degraded).toContain('source:    degraded (partial); files 1, bytes 1024, rows 0');
    expect(degraded).toContain('stopped:   byte-limit');
    expect(degraded).toContain('events:    0 observed (partial)');
    expect(degraded).toContain('diagnostic proposal rate partial');
    expect(degraded).not.toContain('diagnostic proposal rate 0%');

    const missing = formatFleetStatus({
      ...base,
      workspace: {
        ...workspace,
        sourceQuality: {
          sourceState: 'missing', sourcePresent: false, complete: true,
          stopReasons: [], filesRead: 0, bytesRead: 0,
          rowsScanned: 0, invalidRows: 0, unreadableFiles: 0,
        },
      },
    });
    expect(missing).toContain('source:    missing');
    expect(missing).toContain('events:    unavailable');
    expect(missing).toContain('diagnostic proposal rate unavailable');
  });

  it('renders lane lock counts and a bounded sample', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 2 },
      proposals: { pending: 0, frontierPending: 0, applied: 1 },
      merges: { recent: 0 },
      laneLocks: {
        generatedAt: '2026-06-17T00:00:00.000Z',
        active: 2,
        staleInProgress: 1,
        awaitingHostMerge: 1,
        unverifiedApplied: 1,
        lockedVisibleItems: 2,
        samples: [{
          lane: '/repo/a#goal:goal-lane-a',
          repo: '/repo/a',
          reason: 'stale-in-progress',
          goalId: 'goal-lane-a',
          milestoneId: 'goal-lane-a-m0',
          status: 'in-progress',
          title: 'Stale milestone',
          ageMs: 1000,
        }],
      },
      killed: false,
    });

    expect(out).toContain(
      'lane locks:    2 observed active, 1 observed stale, 1 observed handoff, ' +
        '1 observed unverified, 2 observed visible locked',
    );
    expect(out).toContain('lane source:   degraded (incomplete)');
    expect(out).toContain('lock sample:   stale-in-progress a /repo/a#goal:goal-lane-a');
  });

  it('qualifies each lane count from its own source completeness', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 2 },
      proposals: { pending: 0, frontierPending: 0, applied: 1 },
      merges: { recent: 0 },
      laneLocks: {
        generatedAt: '2026-06-17T00:00:00.000Z',
        active: 2,
        staleInProgress: 1,
        awaitingHostMerge: 1,
        unverifiedApplied: 1,
        lockedVisibleItems: 2,
        samples: [],
        sourceQuality: {
          sourceState: 'degraded',
          complete: false,
          reasons: ['proposals-incomplete'],
          sources: {
            enrollment: { sourceState: 'healthy', complete: true, reasons: [] },
            goals: { sourceState: 'healthy', complete: true, reasons: [] },
            proposals: { sourceState: 'degraded', complete: false, reasons: ['proposals-incomplete'] },
            queue: { sourceState: 'healthy', complete: true, reasons: [] },
          },
        },
      },
      killed: false,
    });

    expect(out).toContain(
      'lane locks:    2 observed active, 1 observed stale, 1 observed handoff, ' +
        '1 observed unverified, 2 observed visible locked',
    );
    expect(out).toContain('lane source:   degraded (proposals-incomplete)');
  });

  it('renders intermediate lane snapshots without a per-source quality map as partial', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      laneLocks: {
        generatedAt: '2026-06-17T00:00:00.000Z',
        active: 1,
        staleInProgress: 0,
        awaitingHostMerge: 0,
        unverifiedApplied: 0,
        lockedVisibleItems: 1,
        samples: [],
        sourceQuality: {
          sourceState: 'degraded',
          complete: false,
          reasons: ['goals-incomplete'],
        } as NonNullable<FleetStatus['laneLocks']>['sourceQuality'],
      },
      killed: false,
    });

    expect(out).toContain(
      'lane locks:    1 observed active, 0 observed stale, 0 observed handoff, ' +
        '0 observed unverified, 1 observed visible locked',
    );
    expect(out).toContain('lane source:   degraded (goals-incomplete)');
  });

  it('renders generated queue work counts compactly', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: true, lastTickAt: '2026-06-17T00:00:00.000Z', todaySpentUsd: 0 },
      backends: [],
      queue: {
        backlogItems: 5,
        eligibleBacklogItems: 4,
        cooldownItems: 1,
        pendingItems: 0,
        generatedWork: {
          total: 3,
          selfHeal: 2,
          proposalRepair: 2,
          captureRepairs: 1,
          diagnosticReslices: 1,
          invent: 1,
        },
      },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    });

    expect(out).toContain('generated:     3 total, 2 self-heal items, 2 proposal-repair items, 1 capture repair, 1 no-diff reslice, 1 invent item');
  });

  it('renders live daemon heartbeat and active tick state', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: {
        running: true,
        startedAt: '2026-06-17T00:01:00.000Z',
        lastTickAt: '2026-06-17T00:00:00.000Z',
        lockHeartbeatAt: '2026-06-17T00:02:00.000Z',
        tickInProgress: true,
        activity: {
          source: 'daemon-activity',
          sourceState: 'healthy',
          freshness: 'fresh',
          ownerState: 'alive',
          phase: 'tick',
          phaseStartedAt: '2026-06-17T00:01:30.000Z',
          observedAt: '2026-06-17T00:02:00.000Z',
          ageMs: 0,
          activeChildren: null,
          ownerMatches: true,
        },
        todaySpentUsd: 0,
      },
      backends: [],
      queue: { backlogItems: 0, eligibleBacklogItems: 0, cooldownItems: 0, pendingItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    });

    expect(out).toContain('started:       2026-06-17T00:01:00.000Z');
    expect(out).toContain('last tick:     2026-06-17T00:00:00.000Z');
    expect(out).toContain('current tick:  in progress');
    expect(out).toContain('activity:      tick active');
    expect(out).toContain('heartbeat:     2026-06-17T00:02:00.000Z');
  });

  it('renders post-tick child activity separately from tick progress', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:03:00.000Z',
      daemon: {
        running: true,
        lastTickAt: '2026-06-17T00:02:00.000Z',
        childActivity: true,
        activity: {
          source: 'daemon-activity', sourceState: 'healthy', freshness: 'fresh', ownerState: 'alive', phase: 'post-tick',
          phaseStartedAt: '2026-06-17T00:02:01.000Z', observedAt: '2026-06-17T00:02:30.000Z',
          ageMs: 30_000, activeChildren: 2, ownerMatches: true,
        },
        todaySpentUsd: 0,
      },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    });

    expect(out).toContain('child work:    2 active');
    expect(out).toContain('activity:      2 children active');
    expect(out).not.toContain('current tick:  in progress');
  });

  it('labels stale, missing, and owner-mismatched activity without false zeroes', () => {
    const base = {
      generatedAt: '2026-06-17T00:03:00.000Z',
      backends: [], queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 }, killed: false,
    };
    const activityBase = {
      source: 'daemon-activity' as const,
      phase: 'idle' as const,
      phaseStartedAt: '2026-06-17T00:02:01.000Z',
      observedAt: '2026-06-17T00:02:30.000Z',
      ageMs: 30_000,
      activeChildren: null,
      ownerMatches: true,
      ownerState: 'alive' as const,
    };
    const render = (activity: FleetStatus['daemon']['activity']) => formatFleetStatus({
      ...base,
      daemon: { running: true, lastTickAt: null, todaySpentUsd: 0, activity },
    });

    expect(render({ ...activityBase, sourceState: 'healthy', freshness: 'stale' }))
      .toContain('activity:      activity stale');
    expect(render({ ...activityBase, sourceState: 'missing', freshness: 'unknown' }))
      .toContain('activity:      activity unavailable');
    expect(render({
      ...activityBase, sourceState: 'healthy', freshness: 'fresh', ownerMatches: false,
    })).toContain('activity:      activity owner unavailable');
    expect(render({ ...activityBase, sourceState: 'missing', freshness: 'unknown' }))
      .not.toMatch(/child work:|0 active/);
  });

  it('renders dispatch-yield diagnostic reasons without falling back to raw policy-disabled reasons', () => {
    const base = {
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: true, lastTickAt: '2026-06-17T00:00:00.000Z', todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    };
    const dispatchProduction = {
      windowHours: 24,
      attempts: 4,
      events: 4,
      proposalsCreated: 0,
      noProposal: 4,
      proposalRate: 0,
      spentUsd: 0,
      generatedRepairAttempts: {
        attempts: 2,
        proposalsCreated: 1,
        noProposal: 1,
        proposalRate: 0.5,
        captureRepairs: 1,
        diagnosticReslices: 1,
        proposalRepairs: 0,
      },
      outcomes: {
        proposalCreated: 0,
        emptyDiff: 1,
        gateBlocked: 0,
        engineFailed: 0,
        sandboxFailed: 0,
        proposalCaptureError: 0,
        proposalDisabled: 3,
        unknown: 0,
      },
      topReasons: [
        { reason: 'proposal filing disabled for this api-model attempt', count: 3 },
        { reason: 'engine "local-coder" completed without file changes', count: 1 },
      ],
      diagnosticTopReasons: [
        { reason: 'engine "local-coder" completed without file changes', count: 1 },
      ],
      byBackend: [],
      bySource: [],
      byRepo: [],
      byBackendModel: [],
      byBackendSource: [],
    };

    const out = formatFleetStatus({
      ...base, dispatchProduction, dispatchProductionSource: healthyDispatchProductionSource,
    });
    expect(out).toContain('reasons:   1x engine "local-coder" completed without file changes');
    expect(out).toContain('repair yield: capture 1 attempt, no-diff 1 attempt; 1/2 converted (50%)');
    expect(out).not.toContain('proposal filing disabled');

    const emptyDiagnosticOut = formatFleetStatus({
      ...base,
      dispatchProductionSource: healthyDispatchProductionSource,
      dispatchProduction: {
        ...dispatchProduction,
        diagnosticTopReasons: [],
      },
    });
    expect(emptyDiagnosticOut).not.toContain('reasons:');
    expect(emptyDiagnosticOut).not.toContain('proposal filing disabled');
  });

  it('renders bounded per-arm treatment progress without exposing raw metadata', () => {
    const rawId = 'RAW_TREATMENT_ID_CANARY_M49';
    const rawPayload = 'RAW_TREATMENT_PAYLOAD_CANARY_M49';
    const dispatchProduction: NonNullable<FleetStatus['dispatchProduction']> = {
      windowHours: 24,
      attempts: 5,
      events: 5,
      proposalsCreated: 2,
      noProposal: 3,
      proposalRate: 0.4,
      spentUsd: 0,
      generatedRepairAttempts: {
        attempts: 5,
        proposalsCreated: 2,
        noProposal: 3,
        proposalRate: 0.4,
        captureRepairs: 0,
        diagnosticReslices: 5,
        proposalRepairs: 0,
        treatmentAttribution: {
          eligibleEvents: 7,
          attributedEvents: 5,
          unattributedEvents: 1,
          distinctUnits: 5,
          replayedEvents: 1,
          minimumTerminalUnitsPerArm: 3,
          arms: [
            { repairTreatment: 'target-localization', attributedUnits: 3, terminalUnits: 2, remaining: 1 },
            { repairTreatment: 'baseline-reslice', attributedUnits: 2, terminalUnits: 1, remaining: 2 },
          ],
          gate: 'withheld',
          blockers: ['in-flight', 'unmatched-terminal', 'unattributed', 'replayed', 'source-incomplete'],
          ...{ rawId, rawPayload },
        },
      },
      outcomes: {
        proposalCreated: 2,
        emptyDiff: 3,
        gateBlocked: 0,
        engineFailed: 0,
        sandboxFailed: 0,
        proposalCaptureError: 0,
        proposalDisabled: 0,
        unknown: 0,
      },
      topReasons: [],
      diagnosticTopReasons: [],
      byBackend: [],
      bySource: [],
      byRepo: [],
      byBackendModel: [],
      byBackendSource: [],
    };
    const base = {
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    };

    const out = formatFleetStatus({
      ...base, dispatchProduction, dispatchProductionSource: healthyDispatchProductionSource,
    });

    expect(out).toContain(
      'treatment: baseline-reslice 1/3 terminal, target-localization 2/3 terminal; ' +
        'gate withheld; blockers in-flight, unmatched-terminal, unattributed (+2 more)',
    );
    expect(out).not.toContain(rawId);
    expect(out).not.toContain(rawPayload);

    const withoutTreatment = formatFleetStatus({
      ...base,
      dispatchProductionSource: healthyDispatchProductionSource,
      dispatchProduction: {
        ...dispatchProduction,
        generatedRepairAttempts: {
          ...dispatchProduction.generatedRepairAttempts!,
          treatmentAttribution: undefined,
        },
      },
    });
    expect(withoutTreatment).not.toContain('  treatment:');
  });

  it('labels treatment rates as proposal conversion only', () => {
    const dispatchProduction: NonNullable<FleetStatus['dispatchProduction']> = {
      windowHours: 24,
      attempts: 6,
      events: 6,
      proposalsCreated: 3,
      noProposal: 3,
      proposalRate: 0.5,
      spentUsd: 0,
      generatedRepairAttempts: {
        attempts: 6,
        proposalsCreated: 3,
        noProposal: 3,
        proposalRate: 0.5,
        captureRepairs: 0,
        diagnosticReslices: 6,
        proposalRepairs: 0,
        treatmentAttribution: {
          eligibleEvents: 6,
          attributedEvents: 6,
          unattributedEvents: 0,
          distinctUnits: 6,
          replayedEvents: 0,
          minimumTerminalUnitsPerArm: 3,
          arms: [
            { repairTreatment: 'target-localization', attributedUnits: 3, terminalUnits: 3, remaining: 0 },
            { repairTreatment: 'baseline-reslice', attributedUnits: 3, terminalUnits: 3, remaining: 0 },
          ],
          gate: 'ready',
          blockers: [],
        },
        treatmentConversions: [
          { repairTreatment: 'target-localization', attempts: 3, proposalsCreated: 2, noProposal: 1, proposalRate: 2 / 3 },
          { repairTreatment: 'baseline-reslice', attempts: 3, proposalsCreated: 1, noProposal: 2, proposalRate: 1 / 3 },
        ],
      },
      outcomes: {
        proposalCreated: 3,
        emptyDiff: 3,
        gateBlocked: 0,
        engineFailed: 0,
        sandboxFailed: 0,
        proposalCaptureError: 0,
        proposalDisabled: 0,
        unknown: 0,
      },
      topReasons: [],
      diagnosticTopReasons: [],
      byBackend: [],
      bySource: [],
      byRepo: [],
      byBackendModel: [],
      byBackendSource: [],
    };
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      dispatchProduction,
      dispatchProductionSource: healthyDispatchProductionSource,
      merges: { recent: 0 },
      killed: false,
    });

    expect(out).toContain(
      'treatment: baseline-reslice 3/3 terminal, target-localization 3/3 terminal; gate ready; blockers none; ' +
        'proposal conversion baseline-reslice 1/3 (33%), target-localization 2/3 (67%)',
    );
    expect(out).not.toMatch(/treatment:.*(?:verified|verification|merged|merge quality)/i);
  });

  it('renders all sections and flags the paused banner when killed', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: {
        running: true,
        sourceQuality: { sourceState: 'healthy', complete: true, reason: 'healthy' },
        lastTickAt: '2026-06-17T00:00:00.000Z',
        todaySpentUsd: 1.2345,
      },
      backends: [
        {
          backend: 'builtin',
          dispatchesRecent: 4,
          quota: 'unlimited',
          resource: {
            availability: 'open',
            usedPct: 0,
            cap: null,
            capUnit: null,
            capWindow: null,
            resetsAt: null,
            reason: 'builtin backend is always available',
            snapshotAt: '2026-06-17T00:00:00.000Z',
          },
        },
        {
          backend: 'claude',
          dispatchesRecent: 2,
          quota: 'warn',
          resource: {
            availability: 'not-sensed',
            usedPct: null,
            cap: null,
            capUnit: null,
            capWindow: null,
            resetsAt: null,
            reason: 'no resource sensor reported this allowed backend',
            snapshotAt: null,
          },
        },
      ],
      queue: {
        backlogItems: 7,
        eligibleBacklogItems: 5,
        cooldownItems: 1,
        pendingItems: 1,
        nextEligibleAt: '2026-06-17T01:00:00.000Z',
        repos: {
          enrolled: 3,
          existing: 3,
          withBacklog: 2,
          silent: 1,
          executionProfiles: {
            reposWithProjects: 3,
            reposWithVerifyCommands: 2,
            reposMissingVerifyCommands: 1,
            reposWithVerifyContracts: 1,
            reposWithValidVerifyContracts: 1,
            reposWithExplicitMergeContracts: 1,
            reposMissingExplicitMergeContracts: 2,
            missingVerifyCommands: [
              {
                repo: '/repo/c',
                name: 'c',
                projectKinds: ['python'],
                reason: 'detected python project(s), but no verify command is configured',
              },
            ],
            missingExplicitMergeContracts: [
              {
                repo: '/repo/b',
                name: 'b',
                projectKinds: ['rust'],
                reason: 'missing ashlr.verify.json merge-profile contract',
              },
              {
                repo: '/repo/c',
                name: 'c',
                projectKinds: ['python'],
                reason: 'detected python project(s), but no verify command is configured',
              },
            ],
            packageManagers: [
              { manager: 'bun', repos: 1 },
              { manager: 'cargo', repos: 1 },
            ],
          },
          byTier: [
            { tier: 'core-fleet', repos: 1, items: 5 },
            { tier: 'supporting', repos: 1, items: 2 },
          ],
          top: [
            { repo: '/repo/a', items: 5 },
            { repo: '/repo/b', items: 2 },
          ],
        },
        next: [
          {
            id: 'item-a',
            title: 'Ship autonomy debugger',
            repo: '/repo/a',
            source: 'goal',
            score: 5,
          },
        ],
        shared: {
          enabled: true,
          mode: 'filesystem',
          path: '/shared',
          machineId: 'machine-A',
          leaseMs: 300_000,
          readable: true,
          capability: {
            scope: 'local-primitives-only',
            durabilityPolicy: 'posix-file-and-directory-fsync',
            checked: true,
            verified: true,
            failure: null,
          },
          trustedCoherentStorage: true,
          authorityReady: true,
          activeClaims: 2,
          ownedClaims: 1,
          expiredClaims: 1,
          reclaimableClaims: 1,
          claimsByMachine: [
            { machineId: 'machine-A', active: 1, expired: 0 },
            { machineId: 'machine-B', active: 1, expired: 1 },
          ],
          nextLeaseExpiryAt: '2026-06-17T00:05:00.000Z',
          oldestExpiredMs: 1_000,
          workedEvents: 4,
          cooldownItems: 2,
          usageEntries: 1,
          lock: { present: true, ageMs: 900_000, stale: true },
        },
      },
      proposals: { pending: 3, frontierPending: 1, applied: 5 },
      proposalProduction: {
        windowHours: 24,
        selected: 5,
        claimed: 4,
        dispatched: 3,
        skipped: 1,
        errors: 1,
        proposalsCreated: 2,
        noProposalDispatches: 1,
        suppressedDispatches: 0,
        diagnosticNoProposalDispatches: 1,
        topReasons: [
          { reason: 'agent returned no diff', count: 2 },
          { reason: 'tool timeout', count: 1 },
        ],
        diagnosticTopReasons: [
          { reason: 'agent returned no diff', count: 2 },
          { reason: 'tool timeout', count: 1 },
        ],
        skipReasons: [
          { reason: 'not-attempted', count: 1 },
        ],
        recentNoProposalDispatches: [
          {
            ts: '2026-06-17T00:03:00.000Z',
            itemId: 'item-a',
            title: 'Ship autonomy debugger',
            repo: '/repo/a',
            source: 'goal',
            backend: 'builtin',
            reason: 'agent returned no diff',
          },
        ],
        recentDiagnosticNoProposalDispatches: [
          {
            ts: '2026-06-17T00:03:00.000Z',
            itemId: 'item-a',
            title: 'Ship autonomy debugger',
            repo: '/repo/a',
            source: 'goal',
            backend: 'builtin',
            reason: 'agent returned no diff',
          },
        ],
      },
      dispatchProduction: {
        windowHours: 24,
        attempts: 3,
        events: 3,
        proposalsCreated: 1,
        noProposal: 2,
        proposalRate: 1 / 3,
        spentUsd: 0.003,
        outcomes: {
          proposalCreated: 1,
          emptyDiff: 1,
          gateBlocked: 1,
          engineFailed: 0,
          sandboxFailed: 0,
          proposalCaptureError: 0,
          proposalDisabled: 0,
          unknown: 0,
        },
        attemptShape: {
          backendNoDiff: 1,
          captureOrGateBlocked: 1,
          repairAttempts: 0,
          policyDisabled: 0,
        },
        topReasons: [
          { reason: 'agent returned no diff', count: 2 },
        ],
        byBackend: [
          {
            key: 'local-coder',
            backend: 'local-coder',
            attempts: 2,
            proposalsCreated: 0,
            noProposal: 2,
            proposalRate: 0,
            spentUsd: 0.002,
            outcomes: {
              proposalCreated: 0,
              emptyDiff: 1,
              gateBlocked: 1,
              engineFailed: 0,
              sandboxFailed: 0,
              proposalCaptureError: 0,
              proposalDisabled: 0,
              unknown: 0,
            },
            topReasons: [{ reason: 'agent returned no diff', count: 2 }],
          },
          {
            key: 'codex',
            backend: 'codex',
            attempts: 1,
            proposalsCreated: 1,
            noProposal: 0,
            proposalRate: 1,
            spentUsd: 0.001,
            outcomes: {
              proposalCreated: 1,
              emptyDiff: 0,
              gateBlocked: 0,
              engineFailed: 0,
              sandboxFailed: 0,
              proposalCaptureError: 0,
              proposalDisabled: 0,
              unknown: 0,
            },
            topReasons: [{ reason: 'proposal filed', count: 1 }],
          },
        ],
        bySource: [],
        byRepo: [],
        byBackendModel: [],
        byBackendSource: [],
      },
      dispatchProductionSource: healthyDispatchProductionSource,
      merges: { recent: 2 },
      nextActions: [
        {
          id: 'drain-ready-auto-merges',
          priority: 'high',
          label: 'Drain ready auto-merges',
          detail: '1 pending proposal has cheap preflight-ready evidence.',
          commands: [{
            label: 'Run auto-merge pass',
            argv: ['ashlr', 'daemon', 'start', '--once'],
            shell: 'ashlr daemon start --once',
            safety: 'autonomous-dispatch',
          }],
        },
        {
          id: 'build-backlog',
          priority: 'medium',
          label: 'Build backlog proposals',
          detail: 'Start with Ship autonomy debugger',
          target: '/repo/a',
          commands: [{
            label: 'Run one proposal cycle',
            argv: ['ashlr', 'loop'],
            shell: 'ashlr loop',
            safety: 'autonomous-dispatch',
            cwd: '/repo/a',
          }],
        },
      ],
      autonomyEffectiveness: {
        phase: 'merge-ready',
        canAutoMergeNow: true,
        bottleneck: 'merge-drain',
        summary: '1 proposal is preflight-ready for the auto-merge drain.',
        counts: {
          backlogItems: 7,
          pendingProposals: 3,
          frontierPending: 1,
          awaitingHostMerge: 0,
          preflightReady: 1,
          needsVerification: 1,
          blocked: 2,
          knownVerificationFailed: 1,
          recentMerges: 2,
        },
      },
      autonomousShipReadiness: {
        verdict: 'ready',
        confidence: 'high',
        freshness: {
          generatedAt: '2026-06-17T00:02:00.000Z',
          overall: 'fresh',
          freshestAt: '2026-06-17T00:02:00.000Z',
          stalestAt: '2026-06-17T00:00:00.000Z',
          maxAgeMs: 120_000,
          staleSources: 0,
          unknownSources: 0,
        },
        topBlocker: null,
        primaryAction: {
          id: 'drain-ready-auto-merges',
          priority: 'high',
          label: 'Drain ready auto-merges',
          detail: '1 pending proposal has cheap preflight-ready evidence.',
        },
        sources: [
          {
            id: 'daemon',
            label: 'Daemon',
            status: 'healthy',
            badge: 'healthy',
            freshness: 'fresh',
            observedAt: '2026-06-17T00:00:00.000Z',
            ageMs: 120_000,
            detail: 'daemon running',
            sourceQuality: {
              badge: 'healthy-source',
              label: 'healthy source',
              empty: false,
              sourcePresent: true,
              detail: 'daemon running',
            },
          },
          {
            id: 'auto-merge',
            label: 'Auto-Merge Gate',
            status: 'healthy',
            badge: 'healthy',
            freshness: 'fresh',
            observedAt: '2026-06-17T00:02:00.000Z',
            ageMs: 0,
            detail: '1 ready',
            sourceQuality: {
              badge: 'healthy-zero',
              label: 'healthy zero',
              empty: true,
              sourcePresent: true,
              detail: '1 ready',
            },
          },
        ],
        sourceSummary: {
          healthy: 2,
          degraded: 0,
          blocked: 0,
          unavailable: 0,
          unknown: 0,
        },
        sourceQualitySummary: {
          'healthy-source': 1,
          'healthy-zero': 1,
          'degraded-source': 0,
          'missing-source': 0,
          'stale-source': 0,
          'unknown-source': 0,
        },
      },
      missionBrief: {
        generatedAt: '2026-06-17T00:00:00.000Z',
        directive: 'Drain ready auto-merges',
        confidence: 'high',
        operatingMode: 'local-only',
        blocker: null,
        action: {
          id: 'drain-ready-auto-merges',
          priority: 'high',
          label: 'Drain ready auto-merges',
          detail: '1 pending proposal has cheap preflight-ready evidence.',
        },
        whyNow: '1 proposal is preflight-ready for the auto-merge drain.',
        evidence: {
          readinessVerdict: 'ready',
          effectivenessPhase: 'merge-ready',
          bottleneck: 'merge-drain',
          queueBacklogItems: 7,
          eligibleBacklogItems: 5,
          pendingProposals: 3,
          preflightReady: 1,
          guardBlocked: false,
        },
      },
      autonomy: {
        evidencePacks: 3,
        latestAt: '2026-06-17T00:01:00.000Z',
        allowed: 2,
        denied: 1,
        byTier: { T4: 2, T0: 1 },
        recent: [],
        authorityState: 'ready',
        protocols: { sealedV3: 2, legacy: 1 },
        sourceQuality: {
          sourceState: 'healthy', sourcePresent: true, complete: true,
          filesRead: 3, bytesRead: 1024, invalidFiles: 0, unreadableFiles: 0, limitExceeded: false,
        },
      },
      autonomyControlMode: 'executable',
      autoMergeReadiness: {
        enabled: true,
        trustBasis: 'verification',
        pending: 4,
        preflightReady: 1,
        needsVerification: 1,
        knownVerificationFailed: 1,
        blocked: 2,
        byReason: {
          'known verification failure: npm test': 1,
          'provenance check failed: missing diffHash': 1,
        },
        recentBlockers: [],
        verifierContracts: {
          pendingNeedingVerification: 1,
          withoutVerifyCommands: 1,
          withoutExplicitMergeContract: 1,
          recentGaps: [
            {
              proposalId: 'prop-verify',
              title: 'Needs verification',
              repo: '/repo/c',
              name: 'c',
              withoutVerifyCommands: true,
              withoutExplicitMergeContract: true,
              reason: 'detected python project(s), but no verify command is configured',
            },
          ],
        },
      },
      autonomyDirection: {
        generatedAt: '2026-06-17T00:02:00.000Z',
        mode: 'local-only',
        confidence: 'medium',
        reasons: ['cloud/frontier resources are constrained while local capacity is available'],
        recommendedActions: ['prefer local or builtin engines for new work'],
        resources: { posture: 'constrained', constrained: 1, depleted: 0 },
        guardHealth: { blocked: false, blocks: 0 },
        budgets: { daemonBudgetLevel: 'near', daemonSpentTodayUsd: 1.2345 },
        productionVelocity: {
          enabled: false,
          profile: 'off',
          fillQueueToSlots: false,
          stalePendingTtlHours: Number.POSITIVE_INFINITY,
          maxSlotsPerBackend: 3,
          caps: { localMaxConcurrent: null, nimMaxConcurrent: null, kimiMaxConcurrent: null },
          flags: { gateway: false, resourceAware: false, concurrentDispatch: false, workhorseDispatch: false },
        },
      },
      killed: true,
      killSwitch: { state: 'active', sourceState: 'healthy', reason: 'present' },
      guardHealth: {
        generatedAt: '2026-06-17T00:02:00.000Z',
        blocked: false,
        blocks: [],
        sourceQuality: { sourceState: 'healthy', complete: true, reasons: [] },
      },
    });

    expect(out).toContain('Fleet status');
    expect(out).toContain('[PAUSED');
    expect(out).toContain('Daemon:');
    expect(out).toContain('running');
    expect(out).toContain('$1.2345');
    expect(out).toContain('builtin');
    expect(out).toContain('claude');
    expect(out).toContain('quota=warn');
    expect(out).toContain('resource=open used=0%');
    expect(out).toContain('reason=builtin backend is always available');
    expect(out).toContain('resource=not-sensed');
    expect(out).toContain('7 backlog item(s)');
    expect(out).toContain('eligibility:   5 eligible, 1 cooling, 1 pending');
    expect(out).toContain('next eligible: 2026-06-17T01:00:00.000Z');
    expect(out).toContain('repos:         2/3 active (3 enrolled, 1 silent)');
    expect(out).toContain('top repos:     a:5, b:2');
    expect(out).toContain('focus tiers:   core-fleet:1r/5i, supporting:1r/2i');
    expect(out).toContain('verify roots:   2/3 repos (1 missing; bun:1, cargo:1)');
    expect(out).toContain('merge verify:   1/3 explicit (2 missing)');
    expect(out).toContain('missing verify: c [python: detected python project(s), but no verify command is configured]');
    expect(out).toContain(
      'missing merge:  b [rust: missing ashlr.verify.json merge-profile contract]; ' +
        'c [python: detected python project(s), but no verify command is configured]',
    );
    expect(out).toContain('next:          Ship autonomy debugger (goal, score 5)');
    expect(out).toContain('shared:        authority-ready / 2 active / 1 owned / 1 reclaimable / 2 cooling / stale lock');
    expect(out).toContain('machine-A:1');
    expect(out).toContain('machine-B:1(+1 reclaimable)');
    expect(out).toContain('frontier pending:  1');
    expect(out).toContain('applied:           5');
    expect(out).toContain('Proposal production:');
    expect(out).toContain('window:    24h');
    expect(out).toContain('queue:     selected 5, claimed 4, dispatched 3, skipped 1');
    expect(out).toContain('output:    proposals 2, no-proposal 1, suppressed 0, errors 1');
    expect(out).toContain('2x agent returned no diff');
    expect(out).toContain('recent:    builtin a Ship autonomy debugger (agent returned no diff)');
    expect(out).toContain('Dispatch yield:');
    expect(out).toContain('output:    reported proposal-created 1/3 (33%), no-proposal 2');
    expect(out).toContain('backends:  local-coder 0/2 0%; codex 1/1 100%');
    expect(out).toContain('2 auto-merge(s)');
    expect(out).toContain('Mission brief:');
    expect(out).toContain('directive:  Drain ready auto-merges');
    expect(out).toContain('confidence: high');
    expect(out).toContain('blocker:    none');
    expect(out).toContain('action:     Drain ready auto-merges: 1 pending proposal has cheap preflight-ready evidence.');
    expect(out).toContain('why now:    1 proposal is preflight-ready for the auto-merge drain.');
    expect(out).toContain('evidence:   verdict ready, phase merge-ready, backlog 5/7, pending 3, ready 1');
    expect(out).toContain('Next actions:');
    expect(out).toContain('[high] Drain ready auto-merges');
    expect(out).toContain('cmd: Run auto-merge pass: ashlr daemon start --once (autonomous-dispatch)');
    expect(out).toContain('[medium] Build backlog proposals [a]: Start with Ship autonomy debugger');
    expect(out).toContain('cmd: Run one proposal cycle: ashlr loop @ a (autonomous-dispatch)');
    expect(out).toContain('Autonomy effectiveness:');
    expect(out).toContain('phase:      merge-ready');
    expect(out).toContain('bottleneck: merge-drain');
    expect(out).toContain('merge now:  yes');
    expect(out).toContain('counts:     backlog 7, pending 3, ready 1, verify 1, blocked 2, host 0');
    expect(out).toContain('Autonomous ship readiness:');
    expect(out).toContain('verdict:    ready (high confidence, fresh sources)');
    expect(out).toContain('top block:  none');
    expect(out).toContain('action:     Drain ready auto-merges: 1 pending proposal has cheap preflight-ready evidence.');
    expect(out).toContain('sources:    daemon:healthy-source, auto-merge:healthy-zero');
    expect(out).toContain('Autonomy evidence:');
    expect(out).toContain('packs:     3');
    expect(out).toContain('denied:    1');
    expect(out).toContain('T4:2');
    expect(out).toContain('Auto-merge readiness:');
    expect(out).toContain('enabled:   yes');
    expect(out).toContain('trust:     verification');
    expect(out).toContain('pending:   4 (preflight 1, verify 1, blocked 2)');
    expect(out).toContain('failed:    1 known verification failure(s)');
    expect(out).toContain('verifiers: 1 need verification (1 no commands, 1 no merge contract)');
    expect(out).toContain('verifier gaps: c: detected python project(s), but no verify command is configured');
    expect(out).toContain('1x known verification failure: npm test');
    expect(out).toContain('Autonomy direction:');
    expect(out).toContain('control:    executable');
    expect(out).toContain('mode:       local-only');
    expect(out).toContain('confidence: medium');
    expect(out).toContain('resources:  constrained (1 constrained, 0 depleted)');
    expect(out).toContain('budget:     near');
  });

  it('withholds composite post-merge metrics when either required source is missing', () => {
    const adverse: PostMergeObservationReadResult = {
      observations: [],
      sourceState: 'healthy',
      sourcePresent: true,
      complete: true,
      stopReasons: [],
      filesRead: 1,
      bytesRead: 32,
      physicalRows: 0,
      invalidRows: 0,
      conflictingEvents: 0,
      duplicateRows: 0,
      supersededRows: 0,
      limitExceeded: false,
    };
    const stability: PostMergeStabilityReadResult = {
      witnesses: [],
      manifests: [],
      cohortSummary: {
        completeCohorts: 0,
        releasedWitnesses: 0,
        distinctRepoDigests: 0,
      },
      sourceState: 'missing',
      sourcePresent: false,
      complete: true,
      stopReasons: [],
      filesRead: 0,
      bytesRead: 0,
      physicalRows: 0,
      invalidRows: 0,
      oversizedRows: 0,
      orphanWitnesses: 0,
      incompleteManifests: 0,
      conflictingCohorts: 0,
      duplicateRows: 0,
      releasedCohorts: 0,
      limitExceeded: false,
    };

    const adverseOnly = projectPostMergeComposite(adverse, stability);
    expect(adverseOnly).toMatchObject({
      source: {
        sourceState: 'degraded',
        sourcePresent: true,
        complete: false,
        stopReasons: ['stability-source-missing'],
      },
    });
    expect(adverseOnly.cohort).toBeUndefined();

    const stabilityOnly = projectPostMergeComposite(
      { ...adverse, sourceState: 'missing', sourcePresent: false, complete: true, filesRead: 0, bytesRead: 0 },
      { ...stability, sourceState: 'healthy', sourcePresent: true, complete: true, filesRead: 1, bytesRead: 32 },
    );
    expect(stabilityOnly).toMatchObject({
      source: {
        sourceState: 'degraded',
        sourcePresent: true,
        complete: false,
        stopReasons: ['adverse-source-missing'],
      },
    });
    expect(stabilityOnly.cohort).toBeUndefined();
  });

  it('renders omitted workspace provenance as unknown and withholds zero aggregates', async () => {
    const status = await buildFleetStatus(baseConfig());
    expect(status.workspace).toBeDefined();
    status.workspace = { ...status.workspace!, sourceQuality: undefined };

    const out = formatFleetStatus(status);

    expect(out).toContain('Global workspace:');
    expect(out).toContain('source:    unknown');
    expect(out).toContain('events:    unavailable');
    expect(out).toContain('machines:  unavailable');
    expect(out).not.toContain('events:    0\n');
    expect(out).toContain('Auto-merge canary promotion readiness (observation only):');
    expect(out).toContain('scope caps: 4 file(s), 150 changed line(s)');
    expect(out).toContain('cap source: default');
    expect(status.autoMergeCanaryPromotionReadiness).toMatchObject({
      authority: 'observation-only',
      verdict: 'blocked',
      activationPermitted: false,
      scopeCaps: { maxFiles: 4, maxLines: 150, source: 'default' },
    });
    expect(status.autoMergeCanaryPromotionReadiness?.blockers.map((entry) => entry.code))
      .not.toContain('scope-caps-unavailable');
  });

  it('keeps explicit null scope caps blocked and unavailable', async () => {
    const cfg = baseConfig();
    cfg.foundry = {
      autoMerge: {
        maxAutomergeFiles: null,
        maxAutomergeLines: null,
      },
    } as unknown as NonNullable<AshlrConfig['foundry']>;

    const status = await buildFleetStatus(cfg);
    const out = formatFleetStatus(status);

    expect(out).toContain('scope caps: unavailable file(s), unavailable changed line(s)');
    expect(out).toContain('cap source: invalid');
    expect(status.autoMergeCanaryPromotionReadiness).toMatchObject({
      verdict: 'blocked',
      activationPermitted: false,
      scopeCaps: { maxFiles: null, maxLines: null, source: 'invalid' },
    });
    expect(status.autoMergeCanaryPromotionReadiness?.blockers.map((entry) => entry.code))
      .toContain('scope-caps-unavailable');
  });

  it('renders schema-v1 promotion payloads without inventing scope identity', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-07-29T02:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
      autoMergeCanaryPromotionReadiness: {
        schemaVersion: 1,
        authority: 'observation-only',
        observedAt: '2026-07-29T02:00:00.000Z',
        verdict: 'blocked',
        evidenceReady: false,
        activationPermitted: false,
        blockers: [],
        authorityBlockers: [{
          code: 'enforcement-unsupported',
          severity: 'critical',
          detail: 'unsupported',
        }],
        primaryBlocker: {
          code: 'enforcement-unsupported',
          severity: 'critical',
          detail: 'unsupported',
        },
      },
    } as unknown as FleetStatus);

    expect(out).toContain('scope caps: unavailable file(s), unavailable changed line(s)');
    expect(out).toContain('cap source: unavailable');
    expect(out).toContain('identity:   unavailable via unavailable (observed never)');
  });

  it('omits the paused banner when not killed', () => {
    const out = formatFleetStatus({
      generatedAt: '2026-06-17T00:00:00.000Z',
      daemon: { running: false, lastTickAt: null, todaySpentUsd: 0 },
      backends: [],
      queue: { backlogItems: 0 },
      proposals: { pending: 0, frontierPending: 0, applied: 0 },
      merges: { recent: 0 },
      killed: false,
    });
    expect(out).not.toContain('[PAUSED');
    expect(out).toContain('(none)');
    expect(out).toContain('Proposal production:');
    expect(out).toContain('unavailable');
    expect(out).toContain('Autonomy direction:');
    expect(out).toContain('unavailable');
  });
});
