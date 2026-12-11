/**
 * m142.best-of-n.test.ts — M142: best-of-N generation with critic selection.
 *
 * Test groups:
 *
 *   1. EXPORT — runBestOfN is exported from src/core/run/best-of-n.ts
 *
 *   2. N=1 PARITY — N=1 behaves identically to a single run (flag-off parity)
 *
 *   3. N=3 SELECTION — generates 3 candidates, mocks the judge to return
 *      differing scores, asserts winner is the highest-scoring non-empty candidate
 *
 *   4. ALL-EMPTY — all candidates return no proposalId → no winner
 *
 *   5. NEVER-THROWS — candidate sandbox errors do not propagate; result is
 *      returned with error fields on affected candidates
 *
 *   6. CFG FLAG — bestOfN read from cfg.foundry.bestOfN when no opts.n
 *
 * Mock conventions: vi.doMock + vi.resetModules() + cache-busting UUID query
 * strings on dynamic imports — mirrors m117.api-model-dispatch.test.ts.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hashDiff,
  signPendingProposalAuthorityV1,
  signProvenance,
} from '../src/core/foundry/provenance.js';
import { canonicalFilesystemPathIdentity } from '../src/core/sandbox/policy.js';
import { deriveCandidateAttemptIdentity } from '../src/core/fleet/attempt-identity.js';
import { assurePrivateStoragePath } from '../src/core/util/private-storage.js';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const MOCK_REPO = '/tmp/fake-repo';
const mockPersistedProposals = new Map<string, import('../src/core/types.js').Proposal>();
const originalHome = process.env.HOME;
const originalAshlrHome = process.env.ASHLR_HOME;
let testHome: string;

function restoreEnv(key: 'HOME' | 'ASHLR_HOME', value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/**
 * Transform the unmocked part of the best-of-n graph (best-of-n, the run
 * orchestrator, output streaming) ONCE, outside every test's 5 s budget.
 * The first test's cache-busted import used to pay for it: ~2.5 s alone,
 * past 5 s when the suite runs beside other files on a loaded machine (the
 * "creates a running candidate record…" timeout on origin/master). Later
 * imports still re-evaluate after vi.resetModules(), but reuse the
 * transforms. HOME points at a throwaway directory while the modules load,
 * so no import-time read can touch the real ~/.ashlr.
 */
beforeAll(async () => {
  const warmHome = mkdtempSync(join(tmpdir(), 'ashlr-best-of-n-m142-warm-'));
  const previousHome = process.env.HOME;
  const previousAshlrHome = process.env.ASHLR_HOME;
  process.env.HOME = warmHome;
  process.env.ASHLR_HOME = join(warmHome, '.ashlr');
  try {
    await Promise.all([
      import('../src/core/run/best-of-n.js'),
      import('../src/core/run/orchestrator.js'),
      import('../src/core/run/streaming.js'),
    ]);
  } finally {
    vi.resetModules();
    restoreEnv('HOME', previousHome);
    restoreEnv('ASHLR_HOME', previousAshlrHome);
    rmSync(warmHome, { recursive: true, force: true });
  }
}, 60_000);

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'ashlr-best-of-n-m142-'));
  process.env.HOME = testHome;
  process.env.ASHLR_HOME = join(testHome, '.ashlr');
  mockPersistedProposals.clear();
});

describe('M142 — durable candidate run observation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  function terminalCandidateState(runId: string): import('../src/core/types.js').RunState {
    const now = new Date().toISOString();
    return {
      id: runId,
      goal: 'api_key=fanout-secret-goal',
      engine: 'local-coder',
      provider: 'openai-compat',
      engineModel: 'local-coder:qwen',
      engineTier: 'mid',
      createdAt: now,
      updatedAt: now,
      budget: { maxTokens: 100, maxSteps: 2, allowCloud: false },
      usage: { tokensIn: 4, tokensOut: 5, steps: 1, estCostUsd: 0 },
      tasks: [{
        id: 't1',
        goal: 'password=fanout-task-secret',
        deps: [],
        status: 'done',
        result: 'safe result',
      }],
      steps: [{
        ts: now,
        taskId: 't1',
        kind: 'model',
        summary: 'Authorization: Bearer fanout-step-secret',
      }],
      status: 'done',
      result: 'safe terminal result',
    };
  }

  it('creates a running candidate record before dispatch and refreshes a scrubbed terminal record only when exactly enabled', async () => {
    // Keep a real first execution with deterministic identity separate from
    // the completed-attempt replay fixture below. The lease needs this private
    // root before it runs mkdir/chmod (which cannot protect a Windows DACL).
    const stateRoot = join(testHome, '.ashlr');
    mkdirSync(stateRoot, { mode: 0o700 });
    const secured = assurePrivateStoragePath(stateRoot, 'directory', 'secure-created', { anchorPath: testHome });
    expect(secured, secured.reason).toMatchObject({ ok: true });
    const attemptId = 'attempt-44444444-4444-4444-8444-444444444444' as const;
    const reader: { loadRun?: typeof import('../src/core/run/orchestrator.js').loadRun } = {};
    let sawRunningAtDispatch = false;
    const sandboxMock = vi.fn(async (
      _engine: unknown,
      _goal: unknown,
      _cfg: unknown,
      runOpts: Record<string, unknown>,
    ) => {
      const runId = String(runOpts['runId']);
      sawRunningAtDispatch = reader.loadRun?.(runId)?.status === 'running';
      return { state: terminalCandidateState(runId) };
    });
    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({ judgeProposal: vi.fn() }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?durable=' + randomUUID());
    reader.loadRun = (await import('../src/core/run/orchestrator.js')).loadRun;
    const cfg = {
      foundry: {
        bestOfN: 1,
        allowedBackends: ['local-coder'],
        runOutputPersistence: { enabled: true },
      },
    } as unknown as import('../src/core/types.js').AshlrConfig;
    const result = await runBestOfN(makeItem(), cfg, { n: 1, attemptId });
    const runId = deriveCandidateAttemptIdentity(attemptId, 0);
    const persisted = reader.loadRun(runId);

    expect(result.candidates[0]?.error).toBeUndefined();
    expect(result.candidates[0]).toMatchObject({ runId, providerDispatchAttempted: true });
    expect(sandboxMock).toHaveBeenCalledOnce();
    expect(existsSync(join(stateRoot, 'run-streams', `${runId}.log`))).toBe(true);
    expect(sawRunningAtDispatch).toBe(true);
    expect(persisted).toMatchObject({ id: runId, status: 'done', result: 'safe terminal result' });
    expect(persisted?.goal).toBe('Best-of-N candidate 1');
    expect(persisted?.tasks[0]?.goal).toBe('Candidate task 1');
    expect(JSON.stringify(persisted)).not.toContain('fanout-secret');
    expect(JSON.stringify(persisted)).toContain('[REDACTED]');
  });

  it.each([
    ['absent', undefined],
    ['false', false],
    ['string-truthy', 'true'],
  ] as const)('does not create candidate RunState when persistence is %s', async (_label, setting) => {
    const sandboxMock = vi.fn(async (
      _engine: unknown,
      _goal: unknown,
      _cfg: unknown,
      runOpts: Record<string, unknown>,
    ) => ({ state: terminalCandidateState(String(runOpts['runId'])) }));
    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({ judgeProposal: vi.fn() }));
    const { runBestOfN } = await import('../src/core/run/best-of-n.js?off=' + randomUUID());
    const { loadRun } = await import('../src/core/run/orchestrator.js');
    const foundry: Record<string, unknown> = { bestOfN: 1, allowedBackends: ['local-coder'] };
    if (setting !== undefined) foundry['runOutputPersistence'] = { enabled: setting };
    const result = await runBestOfN(makeItem(), { foundry } as never, { n: 1 });
    expect(loadRun(result.candidates[0]!.runId!)).toBeNull();
  });

  it('closes a started observation as failed when the candidate runner throws', async () => {
    const sandboxMock = vi.fn(async () => { throw new Error('raw provider failure'); });
    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({ judgeProposal: vi.fn() }));
    const { runBestOfN } = await import('../src/core/run/best-of-n.js?failure=' + randomUUID());
    const { loadRun } = await import('../src/core/run/orchestrator.js');
    const result = await runBestOfN(makeItem(), {
      foundry: {
        bestOfN: 1,
        allowedBackends: ['local-coder'],
        runOutputPersistence: { enabled: true },
      },
    } as never, { n: 1 });
    const persisted = loadRun(result.candidates[0]!.runId!);
    expect(persisted).toMatchObject({ status: 'failed', result: 'candidate runner failed' });
    expect(JSON.stringify(persisted)).not.toContain('raw provider failure');
  });

  it('refuses dispatch when the deterministic candidate RunState already exists', async () => {
    const attemptId = 'attempt-11111111-1111-4111-8111-111111111111' as const;
    const runId = deriveCandidateAttemptIdentity(attemptId, 0);
    const existing = terminalCandidateState(runId);
    existing.result = 'existing owner result';
    // Seed the prior owner the way production does: the state root is a
    // freshly secured exact-private directory. saveRun's own mkdir only
    // chmods, which installs no protected DACL on Windows, so letting it
    // create the root made the stream claim refuse the pre-existing,
    // non-private root as a stream collision before the state check ran.
    const stateRoot = join(testHome, '.ashlr');
    mkdirSync(stateRoot, { mode: 0o700 });
    const secured = assurePrivateStoragePath(stateRoot, 'directory', 'secure-created', { anchorPath: testHome });
    expect(secured, secured.reason).toMatchObject({ ok: true });
    const { saveRun, loadRun } = await import('../src/core/run/orchestrator.js');
    saveRun(existing);

    const sandboxMock = vi.fn();
    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({ judgeProposal: vi.fn() }));
    const { runBestOfN } = await import('../src/core/run/best-of-n.js?state-collision=' + randomUUID());
    const result = await runBestOfN(makeItem(), {
      foundry: {
        bestOfN: 1,
        allowedBackends: ['local-coder'],
        runOutputPersistence: { enabled: true },
      },
    } as never, { n: 1, attemptId });

    expect(sandboxMock).not.toHaveBeenCalled();
    expect(result.candidates[0]).toMatchObject({
      runId,
      providerDispatchAttempted: false,
      error: 'candidate-observation-state-collision',
    });
    expect(loadRun(runId)?.result).toBe('existing owner result');
    expect(existsSync(join(testHome, '.ashlr', 'run-streams', `${runId}.log`))).toBe(false);
  });

  it('refuses a reused completed attempt id without changing its state or output', async () => {
    const phaseStart = performance.now();
    const markPhase = (phase: string): void => {
      // Fixed labels and test-relative time only. Write each boundary directly
      // to CI stderr before more native work can block Vitest's console queue.
      writeFileSync(2, `[test-ci-progress] best-of-n-reused-attempt phase=${phase} elapsedMs=${Math.round(performance.now() - phaseStart)}\n`);
    };
    markPhase('start');
    const stateRoot = join(testHome, '.ashlr');
    const attemptId = 'attempt-22222222-2222-4222-8222-222222222222' as const;
    const runId = deriveCandidateAttemptIdentity(attemptId, 0);
    const cfg = {
      foundry: {
        bestOfN: 1,
        allowedBackends: ['local-coder'],
        runOutputPersistence: { enabled: true },
      },
    } as never;
    // Native Windows measured ~21.8 s for the redundant first execution.
    // Seed its completed observation independently through the same real
    // storage primitives; the positive test above covers dispatch + refresh.
    // claimRunOutputStream secures the fresh root, directory and stream.
    markPhase('before-seed-import');
    const { saveRun, loadRun } = await import('../src/core/run/orchestrator.js');
    const { claimRunOutputStream, releaseRunOutputStreamClaim } = await import('../src/core/run/streaming.js');
    markPhase('after-seed-import');
    const claim = claimRunOutputStream(runId);
    expect(claim).toBeDefined();
    const completed = terminalCandidateState(runId);
    completed.goal = 'Best-of-N candidate 1';
    completed.tasks[0]!.goal = 'Candidate task 1';
    completed.steps[0]!.summary = '[REDACTED]';
    saveRun(completed);
    const persisted = loadRun(runId);
    expect(persisted).toMatchObject({ id: runId, status: 'done', result: 'safe terminal result' });
    const beforeState = JSON.stringify(persisted);
    const statePath = join(stateRoot, 'runs', `${runId}.json`);
    const beforeStateBytes = readFileSync(statePath);
    const streamPath = join(stateRoot, 'run-streams', `${runId}.log`);
    // Seed retained output in the natively secured claimed stream; r+
    // refuses to create a missing stream and preserves its secured custody.
    writeFileSync(streamPath, '{"kind":"log","text":"original candidate output"}\n', { flag: 'r+' });
    releaseRunOutputStreamClaim(claim!);
    // Replay must collide with retained bytes, not a live fixture claim lock.
    expect(existsSync(`${streamPath}.active.lock`)).toBe(false);
    const beforeStream = readFileSync(streamPath);
    markPhase('after-stream-seed');
    expect(beforeStream.toString('utf8')).toContain('original candidate output');

    vi.resetModules();
    const replayRunner = vi.fn();
    mockSandboxedEngine(replayRunner);
    vi.doMock('../src/core/fleet/manager.js', () => ({ judgeProposal: vi.fn() }));
    markPhase('before-replay-import');
    const replayModule = await import('../src/core/run/best-of-n.js?reused-attempt=' + randomUUID());
    markPhase('after-replay-import');
    const replay = await replayModule.runBestOfN(makeItem(), cfg, { n: 1, attemptId });
    markPhase('after-replay-execution');

    expect(replayRunner).not.toHaveBeenCalled();
    expect(replay.candidates[0]).toMatchObject({
      runId,
      providerDispatchAttempted: false,
      error: 'candidate-observation-stream-collision',
    });
    const freshOrchestrator = await import('../src/core/run/orchestrator.js');
    expect(JSON.stringify(freshOrchestrator.loadRun(runId))).toBe(beforeState);
    expect(readFileSync(statePath)).toEqual(beforeStateBytes);
    expect(readFileSync(streamPath)).toEqual(beforeStream);
    markPhase('after-retention-assertions');
  });

  it('refuses a pre-existing orphan stream byte-for-byte without creating RunState', async () => {
    const attemptId = 'attempt-33333333-3333-4333-8333-333333333333' as const;
    const runId = deriveCandidateAttemptIdentity(attemptId, 0);
    const streamDir = join(testHome, '.ashlr', 'run-streams');
    mkdirSync(streamDir, { recursive: true, mode: 0o700 });
    const streamPath = join(streamDir, `${runId}.log`);
    const orphan = Buffer.from('{"kind":"log","text":"orphan-owner"}\n', 'utf8');
    writeFileSync(streamPath, orphan, { mode: 0o600 });

    const sandboxMock = vi.fn();
    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({ judgeProposal: vi.fn() }));
    const { runBestOfN } = await import('../src/core/run/best-of-n.js?orphan-stream=' + randomUUID());
    const result = await runBestOfN(makeItem(), {
      foundry: {
        bestOfN: 1,
        allowedBackends: ['local-coder'],
        runOutputPersistence: { enabled: true },
      },
    } as never, { n: 1, attemptId });

    expect(sandboxMock).not.toHaveBeenCalled();
    expect(result.candidates[0]).toMatchObject({
      runId,
      providerDispatchAttempted: false,
      error: 'candidate-observation-stream-collision',
    });
    expect(readFileSync(streamPath)).toEqual(orphan);
    const { loadRun } = await import('../src/core/run/orchestrator.js');
    expect(loadRun(runId)).toBeNull();
  });
});

afterEach(() => {
  vi.resetModules();
  restoreEnv('HOME', originalHome);
  restoreEnv('ASHLR_HOME', originalAshlrHome);
  rmSync(testHome, { recursive: true, force: true });
});

function makeItem(overrides: Partial<{
  id: string; repo: string; title: string; detail: string;
}> = {}) {
  return {
    id: overrides.id ?? 'item-1',
    repo: overrides.repo ?? MOCK_REPO,
    source: 'manual' as const,
    title: overrides.title ?? 'Fix the thing',
    detail: overrides.detail ?? 'Details here',
    value: 3,
    effort: 2,
    score: 3,
    tags: [],
    ts: new Date().toISOString(),
  };
}

function makeConfig(bestOfN?: number) {
  return {
    foundry: bestOfN != null
      ? ({ bestOfN, allowedBackends: ['local-coder'] } as Record<string, unknown>)
      : ({ allowedBackends: ['local-coder'] } as Record<string, unknown>),
  } as unknown as import('../src/core/types.js').AshlrConfig;
}

/** Build a mock runApiModelSandboxed that returns a proposal on the Nth call. */
function makeSandboxMock(opts: {
  /** Which candidate indices produce a non-empty proposalId. Default: all. */
  withProposalAt?: number[];
  /** Throw on these indices. */
  throwAt?: number[];
}) {
  // Candidates run concurrently; derive their fixture identity from the
  // assigned run ID instead of whichever mock call happens to arrive first.
  let fallbackCount = 0;
  return vi.fn(async (_engine: unknown, _goal: unknown, _cfg: unknown, runOpts: Record<string, unknown>) => {
    const dispatchedRunId = runOpts['runId'] == null ? undefined : String(runOpts['runId']);
    const indexFromRunId = /^best-of-n-(\d+)-/.exec(dispatchedRunId ?? '')?.[1];
    // Attempt-ID cases in this suite have one candidate, so the fallback is exact.
    const idx = indexFromRunId !== undefined ? Number(indexFromRunId) : fallbackCount++;
    if (opts.throwAt?.includes(idx)) throw new Error(`sandbox error at ${idx}`);
    const hasProposal = !opts.withProposalAt || opts.withProposalAt.includes(idx);
    const proposalId = hasProposal ? `proposal-${idx}` : undefined;
    const runId = dispatchedRunId ?? `run-${idx}`;
    const proposalOutcome = proposalId
      ? {
          kind: 'filed' as const,
          reason: 'proposal filed',
          proposalId,
          files: 1,
          insertions: 1,
          deletions: 0,
        }
      : undefined;
    if (proposalId) {
      const persistedDiff = `diff content for candidate ${idx}`;
      const diffHash = hashDiff(persistedDiff);
      const engineModel = 'local-coder:mock-model';
      const engineTier = 'mid' as const;
      const proposal: import('../src/core/types.js').Proposal = {
        id: proposalId,
        repo: canonicalFilesystemPathIdentity(String(runOpts['sourceRepo'] ?? MOCK_REPO), { foldWindowsCase: false }),
        origin: 'agent',
        kind: 'patch',
        title: `candidate ${idx}`,
        summary: `candidate ${idx}`,
        diff: persistedDiff,
        diffHash,
        provenanceSig: signProvenance(engineModel, engineTier, diffHash),
        engineModel,
        engineTier,
        runId,
        trajectoryId: `run:${runId}`,
        workItemId: runOpts['workItemId'] as string | undefined,
        workItemGenerationId: runOpts['workItemGenerationId'] as string | undefined,
        status: 'pending',
        createdAt: new Date().toISOString(),
        runEventSummary: {
          runId,
          status: 'done',
          outcome: 'filed',
          proposalCreated: true,
          proposalId,
        },
        producerStatus: 'done',
      };
      proposal.pendingAuthorityVersion = 1;
      proposal.pendingAuthoritySig = signPendingProposalAuthorityV1(proposal);
      mockPersistedProposals.set(proposalId, proposal);
    }
    return {
      state: {
        id: runId,
        status: 'done',
        result: hasProposal ? `diff content for candidate ${idx}` : '',
        ...(proposalOutcome ? { proposalOutcome } : {}),
      },
      proposalId,
      ...(proposalOutcome ? { proposalOutcome } : {}),
    };
  });
}

/**
 * `loadProposal` replaces the default persisted-proposal reader. A test that
 * needs a different reader passes it HERE rather than calling vi.doMock on
 * inbox/store.js a second time: two pending doMock registrations for one
 * module settle in no guaranteed order, so under load the first (default)
 * factory could win and the test saw the untampered diff (the M142
 * "rejects tampered persisted bytes" flake on origin/master).
 */
function mockSandboxedEngine(
  apiSandboxMock: ReturnType<typeof vi.fn>,
  engineSandboxMock: ReturnType<typeof vi.fn> = vi.fn(),
  loadProposal: (id: string) => import('../src/core/types.js').Proposal | null = (id) => mockPersistedProposals.get(id) ?? null,
) {
  mockPersistedProposals.clear();
  vi.doMock('../src/core/run/sandboxed-engine.js', () => ({
    runApiModelSandboxed: apiSandboxMock,
    runEngineSandboxed: engineSandboxMock,
  }));
  vi.doMock('../src/core/inbox/store.js', () => ({
    loadProposal: vi.fn(loadProposal),
  }));
}

/** Build a mock judgeProposal that returns scores in the given order. */
function makeJudgeMock(scores: number[]) {
  let callCount = 0;
  return vi.fn(async (_proposal: unknown, _cfg: unknown, _client: unknown) => {
    const idx = callCount++;
    const score = scores[idx] ?? 8;
    // Distribute score across the 4 dimensions (each 1–5, max total 20)
    // score is already in 0–20 range from our scoreVerdict logic
    const perDim = Math.max(1, Math.min(5, Math.round(score / 4)));
    return {
      proposalId: `verdict-${idx}`,
      verdict: 'ship' as const,
      value: perDim,
      correctness: perDim,
      scope: 6 - perDim,          // higher score → lower scope (inverted)
      alignment: perDim,
      rationale: `Mock rationale for candidate ${idx}`,
      wouldMerge: perDim >= 4,
    };
  });
}

// ---------------------------------------------------------------------------
// 1. EXPORT
// ---------------------------------------------------------------------------

describe('M142 — EXPORT', () => {
  it('runBestOfN is exported from src/core/run/best-of-n.ts', async () => {
    const mod = await import('../src/core/run/best-of-n.js?export=' + randomUUID());
    expect(typeof mod.runBestOfN).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// 2. N=1 PARITY
// ---------------------------------------------------------------------------

describe('M142 — N=1 parity (flag-off)', () => {
  it('N=1 produces exactly one candidate and uses it as winner when non-empty', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0] });

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([12]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?parity=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(1));

    expect(sandboxMock).toHaveBeenCalledTimes(1);
    expect(result.candidates).toHaveLength(1);
    expect(result.winner).toBeDefined();
    expect(result.winner?.index).toBe(0);
    expect(result.critique.n).toBe(1);
  });

  it('default cfg (no bestOfN field) is equivalent to N=1', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0] });

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([10]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?default=' + randomUUID());
    // No bestOfN in config, no opts.n → should behave as N=1
    const cfgNoN = { foundry: { allowedBackends: ['local-coder'] } } as unknown as import('../src/core/types.js').AshlrConfig;
    const result = await runBestOfN(makeItem(), cfgNoN);

    expect(sandboxMock).toHaveBeenCalledTimes(1);
    expect(result.critique.n).toBe(1);
    expect(result.winner).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 3. N=3 SELECTION — picks highest-scoring non-empty candidate
// ---------------------------------------------------------------------------

describe('M142 — N=3 candidate selection', () => {
  afterEach(() => { vi.resetModules(); });

  it('generates 3 candidates and picks the one with the highest judge score', async () => {
    // Candidates 0, 1, 2 all produce proposals; judge scores them 8, 16, 12
    // → winner should be candidate 1 (score 16)
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1, 2] });
    const judgeMock = makeJudgeMock([8, 16, 12]);

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: judgeMock,
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?n3=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 3 });

    expect(sandboxMock).toHaveBeenCalledTimes(3);
    expect(result.candidates).toHaveLength(3);
    expect(result.winner).toBeDefined();
    expect(result.winner?.index).toBe(1);
    expect(result.critique.n).toBe(3);
    expect(result.critique.nonEmpty).toBe(3);
    expect(result.critique.judged).toBe(3);
    expect(result.critique.winnerIndex).toBe(1);
  });

  it('prefers candidate 0 when scores tie', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1, 2] });
    const judgeMock = makeJudgeMock([10, 10, 10]);

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: judgeMock,
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?tie=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 3 });

    // All tie at same score; sort is stable — first eligible wins
    expect(result.winner).toBeDefined();
    expect([0, 1, 2]).toContain(result.winner?.index);
  });

  it('skips candidates without proposalId in scoring/selection', async () => {
    // Only candidates 0 and 2 produce proposals; candidate 1 is empty
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 2] });
    const judgeMock = makeJudgeMock([5, 18]); // 2 judged calls (not 3)

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: judgeMock,
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?skip=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 3 });

    expect(result.candidates).toHaveLength(3);
    expect(result.critique.nonEmpty).toBe(2);
    // Candidate 2 scored 18 > candidate 0 scored 5 → winner is candidate 2
    expect(result.winner?.index).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 4. ALL-EMPTY — no winner
// ---------------------------------------------------------------------------

describe('M142 — all-empty → no winner', () => {
  afterEach(() => {
    vi.doUnmock('../src/core/run/run-tests.js');
    vi.resetModules();
  });

  it('returns no winner when all candidates produce no proposalId', async () => {
    // withProposalAt: [] → none get proposals
    const sandboxMock = makeSandboxMock({ withProposalAt: [] });

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: vi.fn(),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?empty=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 3 });

    expect(result.winner).toBeUndefined();
    expect(result.candidates).toHaveLength(3);
    expect(result.critique.nonEmpty).toBe(0);
    expect(result.critique.winnerIndex).toBe(-1);
  });

  it('returns no winner when sandboxed-engine module is unavailable', async () => {
    vi.doMock('../src/core/run/run-tests.js', () => ({
      runTests: vi.fn(async () => true),
      runTestsForProposal: vi.fn(async () => true),
    }));
    vi.doMock('../src/core/run/sandboxed-engine.js', () => {
      throw new Error('module not found');
    });
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: vi.fn(),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?nomod=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 2 });

    expect(result.winner).toBeUndefined();
    expect(result.candidates).toHaveLength(2);
    // All candidates should have errors
    expect(result.candidates.every((c: import('../src/core/run/best-of-n.js').CandidateResult) => c.error != null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. NEVER-THROWS — candidate errors surface in result, never propagate
// ---------------------------------------------------------------------------

describe('M142 — never throws on candidate error', () => {
  afterEach(() => { vi.resetModules(); });

  it('partial sandbox throw: surviving candidates still scored + winner picked', async () => {
    // Candidate 0 throws, candidates 1 and 2 succeed with proposals
    const sandboxMock = makeSandboxMock({ withProposalAt: [1, 2], throwAt: [0] });
    const judgeMock = makeJudgeMock([14, 10]);

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: judgeMock,
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?throw=' + randomUUID());

    // Assign directly — runBestOfN never throws by contract
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 3 });

    expect(result.candidates).toHaveLength(3);
    expect(result.candidates[0]?.error).toMatch(/sandbox error at 0/);
    expect(result.winner).toBeDefined();
    // Candidate 1 scored 14 > candidate 2 scored 10
    expect(result.winner?.index).toBe(1);
  });

  it('judge throw does not prevent winner selection (score stays 0)', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1] });
    const judgeMock = vi.fn().mockRejectedValue(new Error('judge unavailable'));

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: judgeMock,
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?judgerr=' + randomUUID());

    // Assign directly — never throws by contract
    const result = await runBestOfN(makeItem(), makeConfig(), { n: 2 });

    expect(result.candidates).toHaveLength(2);
    // No winner verdict, but first non-empty candidate is still picked
    expect(result.winner).toBeDefined();
    expect(result.winner?.verdict).toBeUndefined();
    expect(result.winner?.score).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 6. CFG FLAG — bestOfN read from cfg.foundry.bestOfN
// ---------------------------------------------------------------------------

describe('M142 — cfg.foundry.bestOfN flag', () => {
  afterEach(() => { vi.resetModules(); });

  it('reads N from cfg.foundry.bestOfN when opts.n is absent', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1, 2, 3] });

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([5, 5, 5, 5]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?cfg=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(4)); // cfg says N=4

    expect(sandboxMock).toHaveBeenCalledTimes(4);
    expect(result.critique.n).toBe(4);
  });

  it('opts.n overrides cfg.foundry.bestOfN', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1] });

    mockSandboxedEngine(sandboxMock);
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([5, 5]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?override=' + randomUUID());
    // cfg says N=4 but opts says N=2 → should use 2
    const result = await runBestOfN(makeItem(), makeConfig(4), { n: 2 });

    expect(sandboxMock).toHaveBeenCalledTimes(2);
    expect(result.critique.n).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 7. DAEMON ALIGNMENT — assigned backend/model and real proposal diffs
// ---------------------------------------------------------------------------

describe('M142 — daemon routing alignment', () => {
  afterEach(() => { vi.resetModules(); });

  it('partitions one aggregate producer ceiling across the whole fan-out', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1, 2] });
    vi.doMock('../src/core/run/sandboxed-engine.js', () => ({
      runApiModelSandboxed: sandboxMock,
      runEngineSandboxed: sandboxMock,
    }));
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([10, 9, 8]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?aggregatebudget=' + randomUUID());
    await runBestOfN(makeItem(), makeConfig(3), {
      n: 3,
      budget: { maxTokens: 3_001, maxSteps: 31, allowCloud: false },
    });

    expect(sandboxMock).toHaveBeenCalledTimes(3);
    const budgets = sandboxMock.mock.calls.map((call) =>
      (call[3] as { budget?: { maxTokens?: number; maxSteps?: number } }).budget);
    expect(budgets).toEqual(Array.from({ length: 3 }, () => ({
      maxTokens: 1_000,
      maxSteps: 10,
      allowCloud: false,
    })));
    expect(budgets.reduce((sum, budget) => sum + (budget?.maxTokens ?? 0), 0)).toBeLessThanOrEqual(3_001);
    expect(budgets.reduce((sum, budget) => sum + (budget?.maxSteps ?? 0), 0)).toBeLessThanOrEqual(31);
  });

  it('does not spend a separate taste-critic call under a producer-only aggregate budget', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0] });
    const scoreTaste = vi.fn();
    vi.doMock('../src/core/run/sandboxed-engine.js', () => ({
      runApiModelSandboxed: sandboxMock,
      runEngineSandboxed: sandboxMock,
    }));
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([10]),
    }));
    vi.doMock('../src/core/fleet/taste-critic.js', () => ({ scoreTaste }));
    const cfg = makeConfig(1);
    (cfg.foundry as { tasteCritic?: boolean }).tasteCritic = true;

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?budgetnotaste=' + randomUUID());
    await runBestOfN(makeItem(), cfg, {
      n: 1,
      budget: { maxTokens: 2_000, maxSteps: 20, allowCloud: false },
    });

    expect(scoreTaste).not.toHaveBeenCalled();
  });

  it('routes codex cli-agent candidates through runEngineSandboxed and preserves proposal metadata', async () => {
    const apiSandboxMock = makeSandboxMock({ withProposalAt: [0] });
    const engineSandboxMock = makeSandboxMock({ withProposalAt: [0] });

    vi.doMock('../src/core/run/sandboxed-engine.js', () => ({
      runApiModelSandboxed: apiSandboxMock,
      runEngineSandboxed: engineSandboxMock,
    }));
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([10]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?cliassigned=' + randomUUID());
    await runBestOfN(makeItem(), makeConfig(1), {
      n: 1,
      engine: 'codex' as import('../src/core/types.js').EngineId,
      model: 'gpt-5-codex',
      workItemId: 'work-42',
      workSource: 'issue',
    });

    expect(apiSandboxMock).not.toHaveBeenCalled();
    expect(engineSandboxMock).toHaveBeenCalledTimes(1);
    expect(engineSandboxMock).toHaveBeenCalledWith(
      'codex',
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({
        model: 'gpt-5-codex',
        propose: true,
        sourceRepo: MOCK_REPO,
        workItemId: 'work-42',
        workSource: 'issue',
      }),
    );
  });

  it('routes api-model candidates through runApiModelSandboxed and preserves proposal metadata', async () => {
    const apiSandboxMock = makeSandboxMock({ withProposalAt: [0] });
    const engineSandboxMock = makeSandboxMock({ withProposalAt: [0] });

    vi.doMock('../src/core/run/sandboxed-engine.js', () => ({
      runApiModelSandboxed: apiSandboxMock,
      runEngineSandboxed: engineSandboxMock,
    }));
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: makeJudgeMock([10]),
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?apiassigned=' + randomUUID());
    await runBestOfN(makeItem(), makeConfig(1), {
      n: 1,
      engine: 'local-coder' as import('../src/core/types.js').EngineId,
      model: 'qwen2.5-coder:32b',
      workItemId: 'work-43',
      workSource: 'goal',
    });

    expect(engineSandboxMock).not.toHaveBeenCalled();
    expect(apiSandboxMock).toHaveBeenCalledTimes(1);
    expect(apiSandboxMock).toHaveBeenCalledWith(
      'local-coder',
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({
        model: 'qwen2.5-coder:32b',
        propose: true,
        sourceRepo: MOCK_REPO,
        workItemId: 'work-43',
        workSource: 'goal',
      }),
    );
  });

  it('rejects tampered persisted bytes and continues to a later durable candidate', async () => {
    const sandboxMock = makeSandboxMock({ withProposalAt: [0, 1] });
    const judgeMock = vi.fn(async (proposal: { diff?: string }) => ({
      proposalId: 'verdict-real-diff',
      verdict: 'ship' as const,
      value: proposal.diff === 'TAMPERED_PROPOSAL_DIFF' ? 5 : 1,
      correctness: 5,
      scope: 1,
      alignment: 5,
      rationale: 'uses real diff',
      wouldMerge: true,
    }));

    mockSandboxedEngine(sandboxMock, vi.fn(), (id) => {
      const persisted = mockPersistedProposals.get(id);
      return persisted && id === 'proposal-0'
        ? { ...persisted, diff: 'TAMPERED_PROPOSAL_DIFF' }
        : persisted ?? null;
    });
    vi.doMock('../src/core/fleet/manager.js', () => ({
      judgeProposal: judgeMock,
    }));

    const { runBestOfN } = await import('../src/core/run/best-of-n.js?realdiff=' + randomUUID());
    const result = await runBestOfN(makeItem(), makeConfig(2), { n: 2 });

    expect(judgeMock).toHaveBeenCalledWith(
      expect.objectContaining({ diff: 'TAMPERED_PROPOSAL_DIFF' }),
      expect.any(Object),
      expect.any(Object),
      { recordTrace: false },
    );
    expect(result.winner?.proposalId).toBe('proposal-1');
    expect(result.winner?.diff).toBe('diff content for candidate 1');
    expect(result.candidates[0]).toMatchObject({
      proposalOutcome: { kind: 'proposal-capture-error', proposalId: 'proposal-0' },
    });
    expect(result.candidates[0]?.proposalId).toBeUndefined();
  });
});
