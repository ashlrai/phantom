/**
 * Shared fixture helpers and fail-closed HOME isolation harness for M49
 * fleet-status suites (split across two parallel files for Windows CI).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import type { AshlrConfig, DaemonTick, EngineId, Goal, WorkItem } from '../../src/core/types.js';
import {
  buildAutoMergeCanaryPromotionReadiness,
  buildFleetStatus,
  buildRepairHandoffRolloutStatus,
  repairHandoffProjectionTick,
  buildSkillCorpusReadiness,
  projectPostMergeComposite,
  type FleetStatus,
  type FleetReadinessSourceQuality,
} from '../../src/core/fleet/status.js';
import { cmdFleet, formatFleetStatus } from '../../src/cli/fleet.js';
import { buildProposalFunnelObservability } from '../../src/core/fleet/proposal-funnel-observability.js';
import { buildFleetLaneLocks } from '../../src/core/fleet/lane-lock.js';
import { buildContextEfficiencyStatus } from '../../src/core/fleet/context-efficiency.js';
import { ROUTER_POLICY_VERSION } from '../../src/core/learning/causal.js';
import {
  fleetQuotaReservationPath,
  recordUse,
  reserveFleetQuotaUse,
} from '../../src/core/fleet/quota.js';
import { setKill } from '../../src/core/sandbox/policy.js';
import { SharedStore } from '../../src/core/fleet/shared-store.js';
import { buildAutonomyEvidencePack, persistAutonomyEvidencePack } from '../../src/core/autonomy/evidence-pack.js';
import { evaluateAutonomyPolicy } from '../../src/core/autonomy/policy.js';
import { createProposal, setStatus } from '../../src/core/inbox/store.js';
import { assurePrivateStoragePath, assurePrivateStoragePaths } from '../../src/core/util/private-storage.js';
import {
  hashDiff,
  signJudgeAttestation,
  signLocalMergeIntent,
  signLocalRealizedMergeReceipt,
  signProvenance,
} from '../../src/core/foundry/provenance.js';
import {
  dispatchProductionRunStatusForOutcome,
  recordDispatchProduction as recordDispatchProductionRaw,
  type DispatchProductionEvent,
} from '../../src/core/fleet/dispatch-production-ledger.js';
import { recordDispatchManifest } from '../../src/core/fleet/dispatch-manifest.js';
import { recordBestOfN } from '../../src/core/fleet/best-of-n-ledger.js';
import {
  agentActionsDir,
  recordAgentAction,
  type AgentActionEvent,
} from '../../src/core/fleet/agent-action-ledger.js';
import { recordDecision } from '../../src/core/fleet/decisions-ledger.js';
import { recordOutcome } from '../../src/core/fleet/worked-ledger.js';
import {
  generatedRepairCooldownKey,
  generatedRepairDispatchState,
  recordGeneratedRepairLifecycle,
} from '../../src/core/fleet/generated-repair-lifecycle.js';
import * as fleetRouter from '../../src/core/fleet/router.js';
import {
  LEARNED_ROUTING_MIN_SAMPLES,
  recommendRoute,
} from '../../src/core/run/learned-router.js';
import {
  readRepairHandoffs,
  recordRepairHandoffs,
} from '../../src/core/fleet/repair-handoff-journal.js';
import { workItemObjectiveHash } from '../../src/core/fleet/work-item-objective.js';
import {
  readSkillUseEvents,
  recordSkillCard,
  recordSkillUseEvent,
  sanitizeSkillCard,
} from '../../src/core/fleet/skill-records.js';
import { attestSkillCard } from '../../src/core/fleet/skill-attestation.js';
import { armDaemonSpendGuard, clearDaemonSpendGuard } from '../../src/core/daemon/state.js';
import { writeDaemonActivity } from '../../src/core/daemon/activity.js';
import * as activationPermit from '../../src/core/daemon/activation-permit.js';
import { loadQueuedAutonomyItemsDetailed } from '../../src/core/portfolio/queued-autonomy.js';
import type { Proposal } from '../../src/core/types.js';
import * as inboxMerge from '../../src/core/inbox/merge.js';
import type { PostMergeObservationReadResult } from '../../src/core/fleet/post-merge-observations.js';
import { postMergeObservationLedgerPath } from '../../src/core/fleet/post-merge-observations.js';
import type { PostMergeStabilityReadResult } from '../../src/core/fleet/post-merge-stability.js';


export function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

export function seedAuthenticatedRealizedProposal(
  home: string,
  id: string,
  observedAt: string,
  createdAt = '2026-07-14T08:00:00.000Z',
): Proposal {
  const repo = join(home, `repo-${id}`);
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '--initial-branch=main', repo], { stdio: 'pipe' });
  git(repo, ['config', 'user.email', 'status-test@ashlr.test']);
  git(repo, ['config', 'user.name', 'Status Test']);
  writeFileSync(join(repo, 'README.md'), '# base\n', 'utf8');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'base']);
  const baseBeforeOid = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-b', 'proposal']);
  writeFileSync(join(repo, 'README.md'), '# landed\n', 'utf8');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'proposal']);
  const proposalHeadOid = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', 'main']);
  git(repo, ['merge', '--no-ff', 'proposal', '-m', 'merge proposal']);
  const mergeCommitOid = git(repo, ['rev-parse', 'HEAD']);
  const diffHash = 'a'.repeat(64);
  const unsignedIntent = {
    schemaVersion: 1 as const,
    branch: 'proposal',
    base: 'main',
    baseBeforeOid,
    proposalHeadOid,
    diffHash,
    evidencePackDigest: 'b'.repeat(64),
    authorizationId: 'c'.repeat(32),
    authorizedAt: observedAt,
  };
  const intentAttestation = signLocalMergeIntent(id, repo, unsignedIntent);
  const localMergeIntent = { ...unsignedIntent, attestation: intentAttestation };
  const unsignedRealized = {
    schemaVersion: 1 as const,
    source: 'local-default-branch' as const,
    base: 'main',
    baseBeforeOid,
    proposalHeadOid,
    mergeCommitOid,
    observedAt,
    proposalId: id,
    diffHash,
    intentAttestation,
  };
  const attestation = signLocalRealizedMergeReceipt(id, repo, unsignedRealized);
  const inbox = join(home, '.ashlr', 'inbox');
  mkdirSync(inbox, { recursive: true });
  const proposal: Proposal = {
    id,
    repo,
    origin: 'agent',
    kind: 'patch',
    title: 'Authenticated landed proposal',
    summary: 'Landed-work projection fixture',
    status: 'applied',
    createdAt,
    decidedAt: observedAt,
    diffHash,
    verifyResult: { passed: true, baseHead: baseBeforeOid, diffHash },
    localMergeIntent,
    realizedMerge: { ...unsignedRealized, attestation },
  };
  writeFileSync(join(inbox, `${id}.json`), JSON.stringify(proposal), 'utf8');
  return proposal;
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

export function baseConfig(): AshlrConfig {
  return {
    version: 1,
    roots: ['/tmp'],
    editor: 'cursor',
    staleDays: 30,
    categories: {},
    tidyRules: [],
    keepers: [],
    models: { lmstudio: '', ollama: '', providerChain: [] },
    telemetry: {},
    tools: {},
  } as AshlrConfig;
}

export function withFoundry(foundry: NonNullable<AshlrConfig['foundry']>): AshlrConfig {
  return { ...baseConfig(), foundry };
}

export function actionAuthorityProjection(status: FleetStatus): unknown {
  return {
    nextActions: status.nextActions,
    readinessVerdict: status.autonomousShipReadiness?.verdict,
    topBlocker: status.autonomousShipReadiness?.topBlocker,
    primaryAction: status.autonomousShipReadiness?.primaryAction,
    missionAction: status.missionBrief?.action,
    missionDirective: status.missionBrief?.directive,
    persistentPlaybookCommands: (status.nextActions ?? [])
      .flatMap((action) => action.commands ?? [])
      .filter((command) => command.argv.includes('--persist')),
  };
}

export async function operationalAuthorityProjection(
  status: FleetStatus,
  cfg: AshlrConfig,
  item: WorkItem,
): Promise<unknown> {
  return {
    nextActions: status.nextActions,
    primaryAction: status.autonomousShipReadiness?.primaryAction,
    missionDirective: status.missionBrief?.directive,
    persistentCommands: (status.nextActions ?? [])
      .flatMap((action) => action.commands ?? [])
      .filter((command) => command.argv.includes('--persist')),
    cooldowns: {
      cooldownItems: status.queue.cooldownItems,
      pendingItems: status.queue.pendingItems,
      nextEligibleAt: status.queue.nextEligibleAt,
    },
    router: fleetRouter.routeBackend(item, cfg),
    learnedRouter: await recommendRoute(item, cfg),
  };
}

export function withRoutableMid(foundry: NonNullable<AshlrConfig['foundry']> = {}): AshlrConfig {
  return withFoundry({
    ...foundry,
    allowedBackends: ['local-coder'],
    resourceOverrides: {
      ...foundry.resourceOverrides,
      'local-coder': { availability: 'open', reason: 'm49 routable mid fixture' },
    },
    engines: {
      ...foundry.engines,
      'local-coder': {
        id: 'local-coder',
        kind: 'cli-agent',
        tier: 'mid',
        bin: 'node',
        bins: ['node'],
        argv: ['$GOAL'],
      },
    },
  });
}

export function withRoutableFrontierAndMid(): AshlrConfig {
  const cfg = withRoutableMid();
  cfg.foundry!.allowedBackends = ['nim', 'local-coder'];
  cfg.foundry!.resourceOverrides = {
    ...cfg.foundry!.resourceOverrides,
    nim: { availability: 'open', reason: 'm49 routable frontier fixture' },
  };
  cfg.foundry!.engines = {
    ...cfg.foundry!.engines,
    nim: {
      id: 'nim',
      kind: 'cli-agent',
      tier: 'frontier',
      bin: 'node',
      bins: ['node'],
      argv: ['$GOAL'],
    },
  };
  return cfg;
}

export async function withTemporaryEnv<T>(entries: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(entries)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function withFakeNow<T>(now: Date, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

export function settledLearningTimestamp(): string {
  return new Date(Date.now() - 5 * 60 * 1000).toISOString();
}

export function testAttemptId(event: DispatchProductionEvent): string {
  const digest = createHash('sha256')
    .update(`${event.itemId}\0${event.runId ?? ''}\0${event.ts}`)
    .digest('hex');
  return `attempt-${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function canonicalDispatchFixture(event: DispatchProductionEvent): DispatchProductionEvent {
  const legacyWriterAttempt = typeof event.runId === 'string' &&
    /^attempt-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(event.runId) &&
    event.trajectoryId === `run:${event.runId}`
    ? event.runId
    : undefined;
  const attemptId = event.attemptId ?? legacyWriterAttempt ?? testAttemptId(event);
  const runId = event.runId ?? `run-${attemptId}`;
  return {
    ...event,
    attemptId,
    runId,
    trajectoryId: `run:${attemptId}`,
    runEventSummary: {
      ...(event.runEventSummary ?? {}),
      runId,
      status: dispatchProductionRunStatusForOutcome(event.outcome),
      outcome: event.outcome,
      proposalCreated: event.proposalCreated,
      proposalId: event.proposalId,
    },
  };
}

export function recordDispatchProduction(
  input: DispatchProductionEvent | readonly DispatchProductionEvent[],
): ReturnType<typeof recordDispatchProductionRaw> {
  if (process.platform === 'win32' && process.env.HOME) {
    ensurePrivateAshlrDir(process.env.HOME);
  }
  return recordDispatchProductionRaw(
    Array.isArray(input)
      ? input.map(canonicalDispatchFixture)
      : canonicalDispatchFixture(input as DispatchProductionEvent),
  );
}

export function makeEvidencePack(id: string, generatedAt: string) {
  const proposal: Proposal = {
    id,
    repo: '/tmp/repo',
    origin: 'agent',
    kind: 'patch',
    title: `Proposal ${id}`,
    summary: 'summary',
    diff: [
      'diff --git a/docs/fleet.md b/docs/fleet.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/docs/fleet.md',
      '@@ -0,0 +1 @@',
      '+fleet',
      '',
    ].join('\n'),
    diffHash: `sha256:${id}`,
    engineModel: 'codex:gpt-5.5',
    engineTier: 'frontier',
    status: 'pending',
    createdAt: generatedAt,
  };
  const pack = buildAutonomyEvidencePack({
    proposal,
    target: 'main',
    trustBasis: 'tier',
    remotePreferred: true,
    riskClass: 'low',
    authority: { ok: true, detail: 'authority ok' },
    provenance: { ok: true, detail: 'provenance ok' },
    verification: { passed: true, detail: 'verify ok', commandKinds: ['test'] },
    risk: { ok: true, detail: 'risk ok' },
    scope: { ok: true, detail: 'scope ok' },
  });
  pack.generatedAt = generatedAt;
  pack.policy = evaluateAutonomyPolicy(pack, baseConfig());
  return pack;
}

export function docsDiff(body: string): string {
  return [
    'diff --git a/docs/fleet.md b/docs/fleet.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/docs/fleet.md',
    '@@ -0,0 +1 @@',
    `+${body}`,
    '',
  ].join('\n');
}

export function makeBacklogItem(
  repo: string,
  id: string,
  title: string,
  score = 5,
  source: WorkItem['source'] = 'goal',
  tags: string[] = ['test'],
): WorkItem {
  return {
    id,
    repo,
    source,
    title,
    detail: 'detail',
    value: 5,
    effort: 1,
    score,
    tags,
    ts: '2026-07-03T00:00:00.000Z',
  };
}

export function makeTrustedDiagnosticResliceItem(repo: string, hash = 'abcdef123456', score = 9): WorkItem {
  if (process.platform === 'win32' && process.env.HOME) {
    ensurePrivateAshlrDir(process.env.HOME);
  }
  const parent: DispatchProductionEvent = {
    schemaVersion: 1,
    ts: '2026-07-03T00:00:00.000Z',
    machineId: 'm49',
    itemId: `repo:goal:diagnostic-retry:${hash}`,
    source: 'goal',
    repo,
    title: 'Repair a stalled objective',
    backend: 'local-coder',
    tier: 'mid',
    assignedBy: 'router',
    routeReason: 'test parent route',
    outcome: 'empty-diff',
    proposalCreated: false,
    attemptId: 'attempt-12345678-1234-4123-8123-123456789abc',
    runId: 'attempt-12345678-1234-4123-8123-123456789abc',
    trajectoryId: 'run:attempt-12345678-1234-4123-8123-123456789abc',
    objectiveHash: hash.padEnd(64, 'a').slice(0, 64),
    spentUsd: 0,
    basis: 'run-proposal-outcome',
  };
  recordRepairHandoffs(parent, {
    schemaVersion: 2,
    activation: { id: '11111111-1111-4111-8111-111111111111', activatedAt: '2020-01-01T00:00:00.000Z' },
  });
  const handoff = readRepairHandoffs().observations.find((row) =>
    row.schemaVersion === 2 && row.parentItemId === parent.itemId)!;
  return {
    id: handoff.childItemId,
    repo,
    source: 'self',
    title: 'Reslice no-diff dispatch for repo item repo:goal:stalled',
    detail:
      `Diagnostic reslice: a dispatch completed without file changes.\n` +
      `Original work item: repo:goal:stalled\n` +
      `Dispatch outcome: empty-diff\n` +
      `Action: reslice the work into a smaller concrete edit.`,
    value: 5,
    effort: 1,
    score,
    tags: ['self-heal', 'proposal-repair', 'diagnostic-reslice', 'dispatch-no-diff-reslice', 'no-diff'],
    ts: parent.ts,
    repairHandoffId: handoff.eventId,
    repairGenerationId: handoff.generationId,
    repairTreatmentUnitId: handoff.repairTreatmentUnitId,
    repairTreatment: handoff.repairTreatment,
    repairParentItemId: parent.itemId,
    repairParentSource: parent.source,
    repairParentBackend: parent.backend,
    repairParentTier: parent.tier,
    repairParentObjectiveHash: parent.objectiveHash,
  };
}

export function recordDiagnosticEmpty(
  item: WorkItem,
  attemptId: string,
  backend: 'local-coder' | 'kimi',
  ordinal: 1 | 2,
) {
  const ts = new Date(Date.now() - (3 - ordinal) * 1_000).toISOString();
  const routeReason = `m49 diagnostic attempt ${ordinal}`;
  const event: DispatchProductionEvent = {
    schemaVersion: 1,
    ts,
    itemId: item.id,
    source: item.source,
    repo: item.repo,
    title: item.title,
    backend,
    tier: 'mid',
    assignedBy: 'daemon',
    routeReason,
    outcome: 'empty-diff',
    proposalCreated: false,
    runId: attemptId,
    trajectoryId: `run:${attemptId}`,
    routeSnapshot: {
      backend,
      tier: 'mid',
      assignedBy: 'daemon',
      reason: routeReason,
      routerPolicyVersion: ROUTER_POLICY_VERSION,
    },
    runEventSummary: {
      runId: attemptId,
      status: 'done',
      outcome: 'empty-diff',
      proposalCreated: false,
      costUsd: 0,
    },
    learningSource: 'daemon-dispatch',
    labelBasis: 'dispatch-outcome',
    routerPolicyVersion: ROUTER_POLICY_VERSION,
    objectiveHash: workItemObjectiveHash(item),
    spentUsd: 0,
    basis: 'run-proposal-outcome',
    repairHandoffId: item.repairHandoffId,
    repairGenerationId: item.repairGenerationId,
    repairTreatmentUnitId: item.repairTreatmentUnitId,
    repairTreatment: item.repairTreatment,
    repairAttemptOrdinal: ordinal,
    ...(ordinal === 2 ? { repairPreviousBackend: 'local-coder' as const } : {}),
  };
  expect(recordDispatchProduction(event)).toEqual({ attempted: 1, recorded: 1, failed: 0 });
  return recordGeneratedRepairLifecycle(item, { kind: 'dispatch-proof-empty-diff', eventTs: ts });
}

export function makeTrustedProposalRepairItem(repo: string, id = 'repo:proposal-repair:abcdef123456'): WorkItem {
  return {
    id,
    repo,
    source: 'self',
    title: 'Proposal repair: complete the stalled scheduler fix',
    detail:
      'Proposal repair: produce a corrected proposal.\n' +
      'Proposal: prop-stalled\n' +
      'Original work item: repo:goal:stalled\n' +
      'Produce a fresh complete fix and verify it.',
    value: 4,
    effort: 1,
    score: 4,
    tags: ['self-heal', 'proposal-repair', 'verify'],
    ts: '2026-07-03T00:00:00.000Z',
  };
}

export function makeTrustedCaptureRepairItem(
  repo: string,
  id = 'repo:proposal-repair-capture:abcdef123456',
  score = 9,
): WorkItem {
  return {
    id,
    repo,
    source: 'self',
    title: 'Dispatch capture repair: complete the failed proposal capture',
    detail:
      'Dispatch capture repair: complete the failed proposal capture.\n' +
      'Original work item: repo:self:gate\n' +
      'Dispatch outcome: gate-blocked\n' +
      'Diff metadata: files=1 lines=12\n' +
      'Failure: proposal capture was incomplete.\n' +
      'Produce a fresh complete fix and verify it.',
    value: 5,
    effort: 1,
    score,
    tags: ['self-heal', 'proposal-repair', 'dispatch-capture-repair', 'capture-gate'],
    ts: '2026-07-03T00:00:00.000Z',
  };
}

export function seedHealthyRepairRecoveryEvents(repo: string, now: string): void {
  const base: DispatchProductionEvent = {
    schemaVersion: 1,
    ts: now,
    machineId: 'm49',
    itemId: 'repo:proposal-repair-nodiff:111111111111',
    source: 'self',
    repo,
    title: 'Reslice no-diff dispatch for repo item repo:goal:stalled',
    backend: 'codex',
    tier: 'frontier',
    model: 'gpt-5.5',
    assignedBy: 'daemon',
    routeReason: 'frontier: generated diagnostic no-diff reslice',
    outcome: 'proposal-created',
    proposalCreated: true,
    proposalId: 'prop-repair-1',
    spentUsd: 0,
    reason: 'proposal filed',
    basis: 'run-proposal-outcome',
  };
  recordDispatchProduction([
    base,
    { ...base, itemId: 'repo:proposal-repair-nodiff:222222222222', proposalId: 'prop-repair-2' },
    {
      ...base,
      itemId: 'repo:proposal-repair-nodiff:333333333333',
      proposalCreated: false,
      proposalId: undefined,
      outcome: 'empty-diff',
      reason: 'engine "codex" completed without file changes',
    },
  ]);
}

export function makeGoalRecord(
  repo: string | null,
  id: string,
  status: Goal['status'] = 'active',
  milestoneStatus: Goal['milestones'][number]['status'] = 'pending',
): Goal {
  return {
    id,
    objective: `Close ${id}`,
    project: repo,
    status,
    milestones: status === 'planning'
      ? []
      : [
          {
            id: `${id}-m0`,
            title: 'Ship focused milestone',
            detail: 'Implement the focused milestone.',
            order: 0,
            status: milestoneStatus,
            specId: null,
            swarmId: null,
            proposalId: null,
            createdAt: '2026-07-03T00:00:00.000Z',
            updatedAt: '2026-07-03T00:00:00.000Z',
          },
        ],
    createdAt: '2026-07-03T00:00:00.000Z',
    updatedAt: '2026-07-03T00:00:00.000Z',
  };
}

export function writeGoalRecords(home: string, goals: Goal[]): void {
  const dir = join(home, '.ashlr', 'goals');
  mkdirSync(dir, { recursive: true });
  for (const goal of goals) {
    writeFileSync(join(dir, `${goal.id}.json`), JSON.stringify(goal, null, 2), 'utf8');
  }
}

const securedAshlrDirs = new Set<string>();

export function ensurePrivateAshlrDir(home: string): string {
  const ashlrDir = join(home, '.ashlr');
  if (!existsSync(ashlrDir)) {
    mkdirSync(ashlrDir, { recursive: true, mode: 0o700 });
  }
  if (!securedAshlrDirs.has(ashlrDir)) {
    const assurance = assurePrivateStoragePath(ashlrDir, 'directory', 'secure-created', {
      anchorPath: home,
      timeoutMs: 30_000,
    });
    expect(assurance.ok, assurance.reason).toBe(true);
    securedAshlrDirs.add(ashlrDir);
  }
  return ashlrDir;
}

let winEnrollmentFixtureActive = false;

export function ensurePrivateSubdir(home: string, name: string): string {
  const dir = join(ensurePrivateAshlrDir(home), name);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform === 'win32') {
    const assurance = assurePrivateStoragePath(dir, 'directory', 'secure-created', {
      anchorPath: home,
      timeoutMs: 30_000,
    });
    expect(assurance.ok, assurance.reason).toBe(true);
  }
  return dir;
}

export function ensurePrivateFleetDir(home: string): string {
  return ensurePrivateSubdir(home, 'fleet');
}

function windowsPowerShellExe(): string {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Provision one or more synthetic evidence fixture files with exact private
 * Windows ACLs in a single PowerShell pass, then verify them via the real
 * production batch verifier (`assurePrivateStoragePaths`).
 */
function writePrivateJsonFixtures(
  home: string,
  subdir: string,
  files: ReadonlyArray<{ name: string; content: string }>,
): string[] {
  const targetDir = process.platform === 'win32'
    ? ensurePrivateSubdir(home, subdir)
    : join(home, '.ashlr', subdir);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const writtenPaths: string[] = [];
  for (const file of files) {
    const filePath = join(targetDir, file.name);
    writeFileSync(filePath, file.content, { mode: 0o600 });
    writtenPaths.push(filePath);
  }
  if (process.platform === 'win32' && writtenPaths.length > 0) {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '$paths = [Console]::In.ReadToEnd() | ConvertFrom-Json',
      '$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
      "$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')",
      '$principalValues = @($current.Value, $system.Value) | Select-Object -Unique',
      'foreach ($p in @($paths)) {',
      '  $acl = [System.Security.AccessControl.FileSecurity]::new()',
      '  $acl.SetOwner($current)',
      '  $acl.SetAccessRuleProtection($true, $false)',
      '  foreach ($sidValue in $principalValues) {',
      '    $sid = [System.Security.Principal.SecurityIdentifier]::new($sidValue)',
      '    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(',
      '      $sid,',
      '      [System.Security.AccessControl.FileSystemRights]::FullControl,',
      '      [System.Security.AccessControl.InheritanceFlags]::None,',
      '      [System.Security.AccessControl.PropagationFlags]::None,',
      '      [System.Security.AccessControl.AccessControlType]::Allow',
      '    )',
      '    [void]$acl.AddAccessRule($rule)',
      '  }',
      '  [System.IO.File]::SetAccessControl($p, $acl)',
      '}',
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const res = spawnSync(
      windowsPowerShellExe(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { input: JSON.stringify(writtenPaths), encoding: 'utf8', timeout: 30_000 },
    );
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr).toBe(0);
    const verified = assurePrivateStoragePaths(writtenPaths, { anchorPath: home, timeoutMs: 30_000 });
    expect(verified.ok, verified.reason).toBe(true);
  }
  return writtenPaths;
}

export function writePrivateEvidenceFixtures(
  home: string,
  files: ReadonlyArray<{ name: string; content: string }>,
): string[] {
  return writePrivateJsonFixtures(home, 'evidence', files);
}

/**
 * Seed synthetic proposal JSON fixtures in `~/.ashlr/inbox` with private
 * Windows ACLs provisioned in a single PowerShell pass and verified by the
 * production batch checker, avoiding repeated `createProposal` + `setStatus`
 * subprocess overhead in read-only reader tests.
 */
export function writePrivateProposalFixtures(
  home: string,
  proposals: ReadonlyArray<Proposal>,
): string[] {
  return writePrivateJsonFixtures(
    home,
    'inbox',
    proposals.map((proposal) => ({
      name: `${proposal.id}.json`,
      content: `${JSON.stringify(proposal, null, 2)}\n`,
    })),
  );
}

/**
 * Temporarily assign a Windows fixture file's owner to BUILTIN\Administrators
 * (S-1-5-32-544), read back and assert it differs from the current user SID,
 * run `fn`, and fail-closed restore current-user ownership in `finally`.
 */
export async function withWindowsWrongOwnerFile(
  filePath: string,
  fn: () => Promise<void>,
): Promise<void> {
  if (process.platform !== 'win32') {
    await fn();
    return;
  }
  const setOwnerScript = [
    "$ErrorActionPreference = 'Stop'",
    '$req = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$target = if ($req.owner -eq "current") { $current } else { $req.owner }',
    '$sid = [System.Security.Principal.SecurityIdentifier]::new($target)',
    '$acl = (Get-Item -LiteralPath $req.path -Force).GetAccessControl()',
    '$acl.SetOwner($sid)',
    '[System.IO.File]::SetAccessControl($req.path, $acl)',
    '$actual = (Get-Item -LiteralPath $req.path -Force).GetAccessControl().GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    '[Console]::Out.Write((@{ current = $current; actual = $actual } | ConvertTo-Json -Compress))',
  ].join('\n');
  const encoded = Buffer.from(setOwnerScript, 'utf16le').toString('base64');
  const runOwner = (owner: string): { current: string; actual: string } => {
    const res = spawnSync(
      windowsPowerShellExe(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { input: JSON.stringify({ path: filePath, owner }), encoding: 'utf8', timeout: 30_000 },
    );
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr).toBe(0);
    return JSON.parse(res.stdout) as { current: string; actual: string };
  };
  const before = runOwner('S-1-5-32-544');
  expect(before.actual).toBe('S-1-5-32-544');
  expect(before.actual).not.toBe(before.current);
  try {
    await fn();
  } finally {
    const restored = runOwner('current');
    expect(restored.actual).toBe(restored.current);
  }
}

export function writeEnrollmentFixture(home: string, repos: string[]): void {
  const ashlrDir = ensurePrivateAshlrDir(home);
  const path = join(ashlrDir, 'enrollment.json');
  const stash = join(home, '.secured-enrollment.json');
  if (process.platform === 'win32' && !existsSync(path) && existsSync(stash)) {
    renameSync(stash, path);
    writeFileSync(path, JSON.stringify({ repos }), 'utf8');
    winEnrollmentFixtureActive = true;
    return;
  }
  writeFileSync(path, JSON.stringify({ repos }), 'utf8');
  if (process.platform === 'win32') {
    const assurance = assurePrivateStoragePath(path, 'file', 'secure-created', { anchorPath: ashlrDir });
    expect(assurance.ok, assurance.reason).toBe(true);
    winEnrollmentFixtureActive = true;
  }
}

export function writeBacklogSnapshot(
  home: string,
  repo: string,
  items: WorkItem[],
  generatedAt = new Date().toISOString(),
): void {
  const ashlrDir = ensurePrivateAshlrDir(home);
  mkdirSync(repo, { recursive: true });
  writeEnrollmentFixture(home, [repo]);
  writeFileSync(
    join(ashlrDir, 'backlog.json'),
    JSON.stringify({
      generatedAt,
      repos: [repo],
      items,
    }),
    'utf8',
  );
}

export function createSignedProposal(
  cfg: AshlrConfig,
  opts: {
    title: string;
    diff: string;
    verifyResult?: Proposal['verifyResult'];
    engineTier?: Proposal['engineTier'];
    engineModel?: string;
  },
): Proposal {
  const engineModel = opts.engineModel ?? 'codex:gpt-5.5';
  const engineTier = opts.engineTier ?? 'frontier';
  const diffHash = hashDiff(opts.diff);
  return createProposal(
    {
      repo: resolve('/tmp/repo'),
      origin: 'agent',
      kind: 'patch',
      title: opts.title,
      summary: opts.title,
      diff: opts.diff,
      diffHash,
      engineModel,
      engineTier,
      provenanceSig: signProvenance(engineModel, engineTier, diffHash),
      ...(opts.verifyResult ? { verifyResult: opts.verifyResult } : {}),
    },
    cfg,
  );
}

export function recordFrontierShipDecision(proposal: Proposal): void {
  const judgeEngine = 'claude-opus-4-5';
  recordDecision({
    ts: new Date().toISOString(),
    proposalId: proposal.id,
    action: 'judged',
    engine: judgeEngine,
    model: judgeEngine,
    verdict: 'ship',
    reason: 'frontier judge ship',
    detail: 'would-merge',
    judgeAttestation: signJudgeAttestation({
      proposalId: proposal.id,
      judgeEngine,
      verdict: 'ship',
      diffHash: hashDiff(proposal.diff ?? ''),
    }),
  });
}

export function writeRunningDaemon(home: string, ticks: DaemonTick[] = [], lastTickAt = '2026-07-03T00:05:00.000Z'): void {
  const ashlrDir = ensurePrivateAshlrDir(home);
  writeFileSync(
    join(ashlrDir, 'daemon.json'),
    JSON.stringify({
      running: true,
      pid: process.pid,
      startedAt: '2026-07-03T00:00:00.000Z',
      lastTickAt,
      todayDate: lastTickAt.slice(0, 10),
      todaySpentUsd: 0,
      itemsProcessed: 1,
      ticks,
    }),
    'utf8',
  );
}

export function writeDaemonLock(home: string, heartbeatAt: string, pid = process.pid): void {
  const ashlrDir = join(home, '.ashlr');
  mkdirSync(ashlrDir, { recursive: true });
  writeFileSync(
    join(ashlrDir, 'daemon.lock'),
    JSON.stringify({
      pid,
      token: 'test-token',
      hostname: hostname(),
      acquiredAt: '2026-07-03T00:00:00.000Z',
      heartbeatAt,
    }),
    'utf8',
  );
}


function tryCleanDirContents(dir: string, keep?: Set<string>): boolean {
  if (!existsSync(dir)) return true;
  for (const entry of readdirSync(dir)) {
    if (keep?.has(entry)) continue;
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
  const remaining = readdirSync(dir).filter((entry) => !keep?.has(entry));
  return remaining.length === 0;
}

export function installM49HomeHarness(): { getTmpHome: () => string } {
  let tmpHome = "";
  let sharedWinHome: string | undefined;
  const retiredWinHomes: string[] = [];
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  let prevAshlrHome: string | undefined;

  const retireSharedWinHome = (): void => {
    if (!sharedWinHome) return;
    securedAshlrDirs.delete(join(sharedWinHome, ".ashlr"));
    retiredWinHomes.push(sharedWinHome);
    sharedWinHome = undefined;
    winEnrollmentFixtureActive = false;
  };

  beforeEach(() => {
    winEnrollmentFixtureActive = false;
    if (process.platform === "win32") {
      if (sharedWinHome && existsSync(sharedWinHome)) {
        let cleaned = false;
        try {
          cleaned =
            tryCleanDirContents(sharedWinHome, new Set([".ashlr", ".secured-enrollment.json"])) &&
            tryCleanDirContents(join(sharedWinHome, ".ashlr"));
        } catch {
          cleaned = false;
        }
        if (!cleaned) {
          retireSharedWinHome();
        }
      } else {
        retireSharedWinHome();
      }
      if (!sharedWinHome) {
        sharedWinHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ashlr-m49-")));
      }
      tmpHome = sharedWinHome;
      ensurePrivateAshlrDir(tmpHome);
    } else {
      tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ashlr-m49-")));
    }
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    prevAshlrHome = process.env.ASHLR_HOME;
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome; // win32 homedir()
    process.env.ASHLR_HOME = join(tmpHome, ".ashlr");
  });

  afterEach(() => {
    try {
      setKill(false);
    } catch {
      // best-effort
    }
    if (process.platform === "win32" && winEnrollmentFixtureActive && sharedWinHome) {
      const activePath = join(sharedWinHome, ".ashlr", "enrollment.json");
      const stashPath = join(sharedWinHome, ".secured-enrollment.json");
      try {
        if (existsSync(activePath) && !existsSync(stashPath)) {
          renameSync(activePath, stashPath);
        }
      } catch {
        // Fail closed on EBUSY/cleanup error: rotate to a fresh fixture home next test.
        retireSharedWinHome();
      }
      winEnrollmentFixtureActive = false;
    }
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevAshlrHome === undefined) delete process.env.ASHLR_HOME;
    else process.env.ASHLR_HOME = prevAshlrHome;
    if (process.platform !== "win32") {
      try {
        rmSync(tmpHome, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  });

  afterAll(() => {
    const toRemove = [...retiredWinHomes, ...(sharedWinHome ? [sharedWinHome] : [])];
    sharedWinHome = undefined;
    retiredWinHomes.length = 0;
    for (const dir of toRemove) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  });

  return { getTmpHome: () => tmpHome };
}
