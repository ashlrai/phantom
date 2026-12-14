/**
 * Learned seat evidence: the fleet's own outcome record becomes the seat
 * router's pooled penalty — computed from the same bounded ledgers
 * `phm fleet outcomes` reads, cached for the route call rate, and
 * fail-closed to an unchanged ranking when evidence is absent.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SeatCapacity } from '../src/core/routing/headroom.js';
import {
  computeLearnedSeatEvidence,
  LEARNED_SEAT_EVIDENCE_TTL_MS,
  LEARNED_SEAT_EVENTS_MAX_BYTES,
  learnedSeatRouteEvidence,
  resetLearnedSeatEvidenceCacheForTests,
} from '../src/core/routing/learned-seat-evidence.js';
import {
  learnFleetOutcomes,
  learnedFleetSeatPenalty,
  learnedRepoSeatPenalty,
  learnedSeatPenalty,
} from '../src/core/routing/outcome-learning.js';
import type { MergeQueueEvidence } from '../src/core/router/outcomes.js';
import { appendLedger, type MetricSpec } from '../src/core/improve/outcomes.js';
import { defaultBudgetPolicy } from '../src/core/routing/policy.js';
import { routeSeat } from '../src/core/routing/router.js';

const NOW = Date.parse('2026-11-02T00:00:00.000Z');

function launch(job: string, lane: string, model: string, ts: string, tier = 'work', repo = 'phantom'): string {
  return JSON.stringify({ event: 'launch', job, repo, lane, tier, model, ts });
}
function finish(job: string, lane: string, tokens: number): string {
  return JSON.stringify({ event: 'finish', job, lane, tokens_total: tokens, wall_s: 600 });
}
function merged(job: string, pr: number, mergedAt: string): string {
  return JSON.stringify({
    event: 'publish', source: 'metrics-outcomes-reconciler', jobId: job,
    prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`, outcome: 'MERGED', mergedAt, ts: mergedAt,
  });
}
function closed(job: string, pr: number, closedAt: string): string {
  return JSON.stringify({
    event: 'publish', source: 'metrics-outcomes-reconciler', jobId: job,
    prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`, outcome: 'CLOSED', closedAt, ts: closedAt,
  });
}

/**
 * Devin has two merges and codex-cmp has two closed jobs. A grok-build job
 * outside the work/phantom cell proves pooling ignores job type and repo.
 */
const LEDGER = [
  launch('J-D1', 'devin', 'swe-2-max', '2026-11-01T00:00:00+00:00'),
  finish('J-D1', 'devin', 500),
  merged('J-D1', 1, '2026-11-01T01:00:00+00:00'),
  launch('J-D2', 'devin', 'swe-2-max', '2026-11-01T02:00:00+00:00'),
  finish('J-D2', 'devin', 500),
  merged('J-D2', 2, '2026-11-01T03:00:00+00:00'),
  launch('J-C1', 'codex-cmp', 'gpt-5.4', '2026-11-01T00:00:00+00:00'),
  finish('J-C1', 'codex-cmp', 5000),
  closed('J-C1', 3, '2026-11-01T01:00:00+00:00'),
  launch('J-C2', 'codex-cmp', 'gpt-5.4', '2026-11-01T02:00:00+00:00'),
  finish('J-C2', 'codex-cmp', 5000),
  closed('J-C2', 4, '2026-11-01T03:00:00+00:00'),
  launch('J-G1', 'grok-build', 'grok', '2026-11-01T00:00:00+00:00', 'review', 'elsewhere'),
  finish('J-G1', 'grok-build', 800),
  closed('J-G1', 5, '2026-11-01T01:00:00+00:00'),
].join('\n');

/**
 * Three measured attempts per resource on phantom make the repo-scoped
 * pool trustworthy; grok-build's record lives on `elsewhere`, so phantom's
 * map never sees it.
 */
const REPO_LEDGER = [
  launch('J-D1', 'devin', 'swe-2-max', '2026-11-01T00:00:00+00:00'),
  finish('J-D1', 'devin', 500),
  merged('J-D1', 1, '2026-11-01T01:00:00+00:00'),
  launch('J-D2', 'devin', 'swe-2-max', '2026-11-01T02:00:00+00:00'),
  finish('J-D2', 'devin', 500),
  merged('J-D2', 2, '2026-11-01T03:00:00+00:00'),
  launch('J-D3', 'devin', 'swe-2-max', '2026-11-01T04:00:00+00:00'),
  finish('J-D3', 'devin', 500),
  merged('J-D3', 3, '2026-11-01T05:00:00+00:00'),
  launch('J-C1', 'codex-cmp', 'gpt-5.4', '2026-11-01T00:00:00+00:00'),
  finish('J-C1', 'codex-cmp', 500),
  closed('J-C1', 4, '2026-11-01T01:00:00+00:00'),
  launch('J-C2', 'codex-cmp', 'gpt-5.4', '2026-11-01T02:00:00+00:00'),
  finish('J-C2', 'codex-cmp', 500),
  closed('J-C2', 5, '2026-11-01T03:00:00+00:00'),
  launch('J-C3', 'codex-cmp', 'gpt-5.4', '2026-11-01T04:00:00+00:00'),
  finish('J-C3', 'codex-cmp', 500),
  closed('J-C3', 6, '2026-11-01T05:00:00+00:00'),
  launch('J-G1', 'grok-build', 'grok', '2026-11-01T00:00:00+00:00', 'work', 'elsewhere'),
  finish('J-G1', 'grok-build', 500),
  merged('J-G1', 7, '2026-11-01T01:00:00+00:00'),
  launch('J-G2', 'grok-build', 'grok', '2026-11-01T02:00:00+00:00', 'work', 'elsewhere'),
  finish('J-G2', 'grok-build', 500),
  merged('J-G2', 8, '2026-11-01T03:00:00+00:00'),
  launch('J-G3', 'grok-build', 'grok', '2026-11-01T04:00:00+00:00', 'work', 'elsewhere'),
  finish('J-G3', 'grok-build', 500),
  merged('J-G3', 9, '2026-11-01T05:00:00+00:00'),
].join('\n');

function localSeat(seatId: string): SeatCapacity {
  return {
    seatId, engine: 'local', label: seatId, free: true, windows: [],
    signedOut: false, reachable: true, contextWindow: 65_536, observedAt: null, spentTodayUsd: null,
  };
}

const dirs: string[] = [];
let savedRunsDir: string | undefined;
afterEach(() => {
  resetLearnedSeatEvidenceCacheForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  // Outcome-ledger fixtures land under the shared relocated ASHLR_HOME;
  // drop them so one test's standing keys never leak into the next fold.
  rmSync(join(process.env.ASHLR_HOME!, 'improve', 'outcomes.jsonl'), { recursive: true, force: true });
  if (savedRunsDir === undefined) delete process.env['ASHLR_RUNS_DIR'];
  else process.env['ASHLR_RUNS_DIR'] = savedRunsDir;
  savedRunsDir = undefined;
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'phm-learned-seat-'));
  dirs.push(dir);
  return dir;
}

describe('learnedFleetSeatPenalty', () => {
  it('pools every recorded cell per resource, ignoring job type and repo', () => {
    const learning = learnFleetOutcomes(null, LEDGER);
    const penalty = learnedFleetSeatPenalty(learning);
    // Grok-build only appears because pooling spans job types and repos.
    expect(penalty['devin']).toBe(0);
    expect(penalty['codex-cmp']).toBeGreaterThan(0);
    expect(penalty['codex-cmp']).toBeLessThanOrEqual(1);
    expect(penalty['grok-build']).toBeGreaterThan(0);
    expect(Object.keys(penalty).sort()).toEqual(['codex-cmp', 'devin', 'grok-build']);
    expect(learnedSeatPenalty(learning, 'work', 'phantom')).not.toHaveProperty('grok-build');
    expect(learnedSeatPenalty(learning, 'work', 'phantom')['devin']).toBe(0);
  });

  it('scores ledger-only resources by merge outcomes regardless of token totals', () => {
    const penalty = (devinTokens: number, codexTokens: number) => learnedFleetSeatPenalty(learnFleetOutcomes(null, [
      launch('J-D1', 'devin', 'swe-2-max', '2026-11-01T00:00:00Z'),
      finish('J-D1', 'devin', devinTokens),
      merged('J-D1', 1, '2026-11-01T01:00:00Z'),
      launch('J-C1', 'codex-cmp', 'gpt-5.4', '2026-11-01T00:00:00Z'),
      finish('J-C1', 'codex-cmp', codexTokens),
      closed('J-C1', 2, '2026-11-01T01:00:00Z'),
    ].join('\n')));
    expect(penalty(100_000, 100)).toEqual({ devin: 0, 'codex-cmp': 0.5 });
    expect(penalty(100, 100_000)).toEqual({ devin: 0, 'codex-cmp': 0.5 });
  });

  it('uses measured allowance when every resource has a sample, excluding token and imputed usage', () => {
    const dispatch = [
      '2026-11-01 00:00:00 ASSIGN job=RQ-E1 resource=devin model=swe-2-max type=code repo=phantom priority=normal',
      '2026-11-01 00:10:00 OUTCOME job=RQ-E1 state=merged usage=0.2 minutes=5 breakage=0',
      '2026-11-01 00:00:00 ASSIGN job=RQ-E2 resource=claude model=haiku type=code repo=phantom priority=normal',
      '2026-11-01 00:10:00 OUTCOME job=RQ-E2 state=merged usage=0.8 minutes=5 breakage=0',
    ].join('\n');
    const ledger = [
      launch('J-D1', 'devin', 'swe-2-max', '2026-11-01T00:00:00Z'),
      finish('J-D1', 'devin', 100_000),
      merged('J-D1', 1, '2026-11-01T01:00:00Z'),
      launch('J-C1', 'claude', 'haiku', '2026-11-01T00:00:00Z'),
      merged('J-C1', 2, '2026-11-01T01:00:00Z'),
    ].join('\n');
    const penalty = learnedFleetSeatPenalty(learnFleetOutcomes(dispatch, ledger));
    expect(penalty['devin']).toBe(0);
    expect(penalty['claude']).toBeCloseTo(1 - 1.2 / 1.8);
  });

  it('stays empty when nothing was measured', () => {
    expect(learnedFleetSeatPenalty(learnFleetOutcomes(null, null))).toEqual({});
    expect(learnedFleetSeatPenalty(learnFleetOutcomes('', 'not json\n'))).toEqual({});
  });

  it('ignores merge-queue friction: dirty/fixup rates never move the pooled score', () => {
    // mergeQueue only sets the cells' mergeDirty/mergeFixup flags — the
    // improvement-pattern rates `phm fleet outcomes` prints — while
    // learnedFleetSeatPenalty pools attempts, good merges and allowance
    // readings alone. learned-seat-evidence deliberately does not read
    // merge-events.jsonl for it; pin that boundary so heavy recorded
    // friction cannot silently re-rank seats on evidence the score was
    // never meant to see.
    const frictionEvidence: MergeQueueEvidence = {
      events: 4, blocked_reasons: ['conflict', 'required_checks'], conflicts: 2,
      check_failures: 2, required_check_failures: 1, checks_passed: 0,
      check_observations: 4, retries: 1, retry_failures: 1, recuts: 1, auto_merge: 'enabled',
    };
    const friction = new Map<string, MergeQueueEvidence>(
      ['ashlrai/phantom#1', 'ashlrai/phantom#2', 'ashlrai/phantom#3', 'ashlrai/phantom#4', 'ashlrai/phantom#5']
        .map((key) => [key, frictionEvidence]),
    );
    const plain = learnFleetOutcomes(null, LEDGER);
    const withFriction = learnFleetOutcomes(null, LEDGER, undefined, undefined, friction);
    // Non-vacuous: the friction really did land on the cells' rates.
    expect(plain.cells.some((c) => c.dirtyRate > 0 || c.fixupRate > 0)).toBe(false);
    expect(withFriction.cells.some((c) => c.dirtyRate > 0 || c.fixupRate > 0)).toBe(true);
    expect(learnedFleetSeatPenalty(withFriction)).toEqual(learnedFleetSeatPenalty(plain));
  });
});

describe('learnedRepoSeatPenalty', () => {
  it('pools only the queried repo\'s cells and keeps resources under the attempt floor out', () => {
    const learning = learnFleetOutcomes(null, REPO_LEDGER);
    // nameWithOwner and bare forms join on the ledger's own granularity.
    for (const repo of ['ashlrai/phantom', 'phantom', 'ASHLRAI/Phantom']) {
      const penalty = learnedRepoSeatPenalty(learning, repo);
      expect(penalty['devin']).toBe(0);
      expect(penalty['codex-cmp']).toBeCloseTo(0.75);
      // grok-build's record lives on `elsewhere`; phantom's map never sees it.
      expect(penalty).not.toHaveProperty('grok-build');
    }
    expect(learnedRepoSeatPenalty(learning, 'elsewhere')).toEqual({ 'grok-build': 0 });
    expect(learnedRepoSeatPenalty(learning, 'missing-repo')).toEqual({});
  });

  it('stays empty while every resource is under the attempt floor', () => {
    // LEDGER gives each resource at most two attempts on any one repo.
    const learning = learnFleetOutcomes(null, LEDGER);
    expect(learnedRepoSeatPenalty(learning, 'phantom')).toEqual({});
    expect(learnedRepoSeatPenalty(learning, 'elsewhere')).toEqual({});
  });
});

describe('computeLearnedSeatEvidence', () => {
  it('turns the jobs-ledger tail into a penalty and a provenance note', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), `${LEDGER}\n`);
    const evidence = computeLearnedSeatEvidence({
      runsDir: dir,
      censor: null,
      revertedPrKeys: new Set(),
    });
    expect(evidence.learnedPenalty['devin']).toBe(0);
    expect(evidence.learnedPenalty['codex-cmp']).toBeGreaterThan(0);
    expect(evidence.learningNote).toContain('Fleet outcome learning');
  });

  it('reads an explicit events log and ledger path', () => {
    const dir = scratch();
    const events = join(dir, 'dispatch-events.log');
    const ledger = join(dir, 'jobs.jsonl');
    writeFileSync(events, [
      '2026-11-01 00:00:00 ASSIGN job=RQ-E1 resource=claude model=haiku type=code repo=phantom priority=normal',
      '2026-11-01 00:10:00 OUTCOME job=RQ-E1 state=merged usage=0.2 minutes=5 breakage=0',
    ].join('\n'));
    writeFileSync(ledger, LEDGER);
    const evidence = computeLearnedSeatEvidence({
      eventsPath: events,
      ledgerPath: ledger,
      censor: null,
      revertedPrKeys: new Set(),
    });
    // Claude's allowance reading cannot be compared with ledger-only resources.
    expect(Object.keys(evidence.learnedPenalty).sort()).toEqual(['claude', 'codex-cmp', 'devin', 'grok-build']);
    expect(evidence.learnedPenalty['devin']).toBe(0);
    expect(evidence.learnedPenalty['claude']).toBeCloseTo(1 - (2 / 3) / (3 / 4));
    expect(evidence.learningNote).toBeDefined();
  });

  it('reads the tail of an event log that outgrows the whole-file cap', () => {
    const dir = scratch();
    const events = join(dir, 'dispatch-events.log');
    const ledger = join(dir, 'jobs.jsonl');
    // One comment line past the cap: the fold skips '#' rows, so only the
    // stamped outcome events at the tail carry evidence — exactly what a
    // bounded-tail read keeps where a whole-file read returned nothing.
    const outcome = [
      '2026-11-01 00:00:00 ASSIGN job=RQ-E1 resource=claude model=haiku type=code repo=phantom priority=normal',
      '2026-11-01 00:10:00 OUTCOME job=RQ-E1 state=merged usage=0.2 minutes=5 breakage=0',
    ].join('\n');
    writeFileSync(events, `${'#'.repeat(LEARNED_SEAT_EVENTS_MAX_BYTES)}\n${outcome}\n`);
    writeFileSync(ledger, LEDGER);
    const evidence = computeLearnedSeatEvidence({
      eventsPath: events,
      ledgerPath: ledger,
      censor: null,
      revertedPrKeys: new Set(),
    });
    // Claude exists only through the events log — a whole-file read of the
    // oversized file returned null and left it out of the penalty entirely.
    expect(Object.keys(evidence.learnedPenalty)).toContain('claude');
  });

  it('contributes nothing when every source is missing or unreadable', () => {
    const dir = scratch();
    const evidence = computeLearnedSeatEvidence({
      runsDir: dir,
      eventsPath: join(dir, 'absent.log'),
      ledgerPath: join(dir, 'absent.jsonl'),
      censor: null,
      revertedPrKeys: new Set(),
    });
    expect(evidence).toEqual({ learnedPenalty: {} });
  });

  it('discounts standing-reverted merges enough to flip the pooled winner', () => {
    // devin's two cheap merges and codex-cmp's one cheap merge plus one
    // close are close calls; reverting both devin merges drops its pooled
    // score below codex-cmp's, so the zero-penalty seat changes hands.
    const ledger = [
      launch('J-D1', 'devin', 'swe-2-max', '2026-11-01T00:00:00+00:00'),
      finish('J-D1', 'devin', 500),
      merged('J-D1', 1, '2026-11-01T01:00:00+00:00'),
      launch('J-D2', 'devin', 'swe-2-max', '2026-11-01T02:00:00+00:00'),
      finish('J-D2', 'devin', 500),
      merged('J-D2', 2, '2026-11-01T03:00:00+00:00'),
      launch('J-C1', 'codex-cmp', 'gpt-5.4', '2026-11-01T00:00:00+00:00'),
      finish('J-C1', 'codex-cmp', 500),
      merged('J-C1', 3, '2026-11-01T01:00:00+00:00'),
      launch('J-C2', 'codex-cmp', 'gpt-5.4', '2026-11-01T02:00:00+00:00'),
      finish('J-C2', 'codex-cmp', 500),
      closed('J-C2', 4, '2026-11-01T03:00:00+00:00'),
    ].join('\n');
    const held = computeLearnedSeatEvidence({
      learning: learnFleetOutcomes(null, ledger),
      censor: null,
    });
    const reverted = computeLearnedSeatEvidence({
      learning: learnFleetOutcomes(null, ledger, undefined, new Set(['ashlrai/phantom#1', 'ashlrai/phantom#2'])),
      censor: null,
    });
    expect(held.learnedPenalty['devin']).toBe(0);
    expect(held.learnedPenalty['codex-cmp']).toBeGreaterThan(0);
    expect(reverted.learnedPenalty['codex-cmp']).toBe(0);
    expect(reverted.learnedPenalty['devin']).toBeGreaterThan(0);
  });

  it('joins outcome-ledger reverts through the default standing set, not only the scan journal', () => {
    // The default revertedPrKeys resolution is the full union: a merge a
    // proposal outcome recorded as reverted — evidence
    // improve/revert-outcomes.jsonl never carries — still stops counting
    // as a held merge in the pooled seat score.
    const dir = scratch();
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), [
      launch('J-D1', 'devin', 'swe-2-max', '2026-11-01T00:00:00+00:00'),
      finish('J-D1', 'devin', 500),
      merged('J-D1', 1, '2026-11-01T01:00:00+00:00'),
      launch('J-D2', 'devin', 'swe-2-max', '2026-11-01T02:00:00+00:00'),
      finish('J-D2', 'devin', 500),
      merged('J-D2', 2, '2026-11-01T03:00:00+00:00'),
      launch('J-C1', 'codex-cmp', 'gpt-5.4', '2026-11-01T00:00:00+00:00'),
      finish('J-C1', 'codex-cmp', 500),
      merged('J-C1', 3, '2026-11-01T01:00:00+00:00'),
      launch('J-C2', 'codex-cmp', 'gpt-5.4', '2026-11-01T02:00:00+00:00'),
      finish('J-C2', 'codex-cmp', 500),
      closed('J-C2', 4, '2026-11-01T03:00:00+00:00'),
    ].join('\n') + '\n');
    const metric: MetricSpec = { name: 'gate-ms', direction: 'decrease', runner: { kind: 'npm', script: 'bench:gate' } };
    for (const [proposalId, pr] of [['a1b2c3d4e5', 1], ['b2c3d4e5f6', 2]] as const) {
      appendLedger({ type: 'registered', proposalId, title: `Proposal ${proposalId}`, proposalKind: 'perf', source: { kind: 'deterministic', rule: 'test' }, metric, predictedDelta: null });
      appendLedger({ type: 'pr', proposalId, repository: 'ashlrai/phantom', number: pr });
      appendLedger({ type: 'observed', proposalId, observation: 'merged', sha: 'a'.repeat(40) });
      appendLedger({ type: 'observed', proposalId, observation: 'reverted', sha: 'c'.repeat(40) });
    }
    const evidence = computeLearnedSeatEvidence({ runsDir: dir, censor: null });
    expect(evidence.learnedPenalty['codex-cmp']).toBe(0);
    expect(evidence.learnedPenalty['devin']).toBeGreaterThan(0);
  });

  it('reorders routeSeat candidates and appends the note only with evidence', () => {
    const fleet = [localSeat('codex-cmp'), localSeat('devin')];
    const policy = defaultBudgetPolicy();
    const req = { task: 'code' as const, difficulty: 'medium' as const, autonomous: true };
    const learning = learnFleetOutcomes(null, LEDGER);
    const empty = computeLearnedSeatEvidence({ learning: learnFleetOutcomes(null, null), censor: null });
    const plain = routeSeat(req, fleet, policy, { nowMs: NOW, ...empty });
    const evidence = computeLearnedSeatEvidence({ learning, censor: null, revertedPrKeys: new Set() });
    const learned = routeSeat(req, fleet, policy, { nowMs: NOW, ...evidence });
    expect(plain.candidates[0]).toBe('codex-cmp');
    expect(learned.candidates).toEqual(['devin', 'codex-cmp']);
    expect(learned.why.endsWith(evidence.learningNote!)).toBe(true);
    expect(plain.why).not.toContain('Fleet outcome learning');
  });

  it('exposes a repo-scoped penalty that is undefined without repo evidence', () => {
    const evidence = computeLearnedSeatEvidence({
      learning: learnFleetOutcomes(null, REPO_LEDGER),
      censor: null,
      revertedPrKeys: new Set(),
    });
    expect(evidence.penaltyForRepo).toBeDefined();
    const phantom = evidence.penaltyForRepo!('ashlrai/phantom') ?? {};
    expect(phantom['devin']).toBe(0);
    expect(phantom['codex-cmp']).toBeCloseTo(0.75);
    expect(phantom).not.toHaveProperty('grok-build');
    expect(evidence.penaltyForRepo!('elsewhere')).toEqual({ 'grok-build': 0 });
    expect(evidence.penaltyForRepo!('missing-repo')).toBeUndefined();
    const empty = computeLearnedSeatEvidence({ learning: learnFleetOutcomes(null, null), censor: null });
    expect(empty.penaltyForRepo).toBeUndefined();
  });
});

describe('learnedSeatRouteEvidence', () => {
  it('serves the cached penalty inside the TTL and recomputes after it', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'queue'), { recursive: true });
    mkdirSync(join(dir, 'metrics'), { recursive: true });
    const ledgerPath = join(dir, 'metrics', 'jobs.jsonl');
    writeFileSync(ledgerPath, LEDGER);
    savedRunsDir = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = dir;

    const first = learnedSeatRouteEvidence(NOW);
    expect(first.learnedPenalty['devin']).toBe(0);
    // A weaker record lands mid-window: inside the TTL the cached answer stands.
    writeFileSync(ledgerPath, [
      launch('J-W1', 'devin', 'swe-2-max', '2026-11-01T00:00:00+00:00'),
      finish('J-W1', 'devin', 9000),
      closed('J-W1', 9, '2026-11-01T01:00:00+00:00'),
    ].join('\n'));
    const within = learnedSeatRouteEvidence(NOW + LEARNED_SEAT_EVIDENCE_TTL_MS - 1);
    expect(within).toBe(first);
    const after = learnedSeatRouteEvidence(NOW + LEARNED_SEAT_EVIDENCE_TTL_MS);
    expect(after.learnedPenalty).not.toEqual(first.learnedPenalty);
  });
});
