import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdFleetRouterWeights, FLEET_ROUTER_WEIGHTS_USAGE } from '../src/cli/fleet-router-weights.js';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { foldRouterOutcomes, readRouterOutcomes, ROUTER_OUTCOME_LEDGER_LIMIT, type RouterOutcome } from '../src/core/router/outcomes.js';
import { proposeRouterWeights } from '../src/core/router/weight-proposals.js';

// Recovery test for the pure proposal slice of PR #6794 (head f9e484e87ec2d01f155cc280e818d2e98519dbe7).
// Runs the real CLI over the real bounded ledger reader. HOME and ASHLR_HOME are temp dirs, so the eval
// projection read stays hermetic. All fixtures are synthetic.

let root: string;
let runs: string;
let logged: string[];
let errored: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'router-weights-634s-'));
  runs = join(root, 'runs');
  mkdirSync(join(runs, 'metrics'), { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
  logged = [];
  errored = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errored.push(a.map(String).join(' ')); });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const ledgerPath = (): string => join(runs, 'metrics', 'jobs.jsonl');
const writeLedger = (rows: object[]): void => writeFileSync(ledgerPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const marketPath = (): string => join(runs, 'metrics', 'work-market.jsonl');
const writeMarket = (rows: object[]): void => writeFileSync(marketPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const emptyTagsPath = (): string => join(runs, 'metrics', 'empty-tags.jsonl');
const writeEmptyTags = (rows: object[]): void => writeFileSync(emptyTagsPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const mergeEventsPath = (): string => join(runs, 'metrics', 'merge-events.jsonl');
const writeMergeEvents = (rows: object[]): void => writeFileSync(mergeEventsPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const rewardSignalsPath = (): string => join(root, 'ashlr', 'metrics', 'reward-signals.jsonl');
const writeRewardSignals = (rows: object[]): void => {
  mkdirSync(join(root, 'ashlr', 'metrics'), { recursive: true });
  writeFileSync(rewardSignalsPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
};
const launchCostsPath = (): string => join(runs, 'metrics', 'launch-cost.jsonl');
const writeLaunchCosts = (rows: object[]): void => writeFileSync(launchCostsPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const jobCostsPath = (): string => join(runs, 'metrics', 'job-cost-model.jsonl');
const writeJobCosts = (rows: object[]): void => writeFileSync(jobCostsPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const crossReviewsPath = (): string => join(root, 'ashlr', 'fleet', 'cross-review.jsonl');
const writeCrossReviews = (rows: (object | string)[]): void => {
  mkdirSync(join(root, 'ashlr', 'fleet'), { recursive: true });
  writeFileSync(crossReviewsPath(), rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
};
const reviewSignalsPath = (): string => join(root, 'ashlr', 'devin', 'review-signals.jsonl');
const writeReviewSignals = (rows: (object | string)[]): void => {
  mkdirSync(join(root, 'ashlr', 'devin'), { recursive: true });
  writeFileSync(reviewSignalsPath(), rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
};
/** A review-signals.jsonl v:1 row in the shape recordDevinReviewSignal appends (src/core/devin/review-signal.ts). */
const reviewSignal = (pr: number, extra: Record<string, unknown> = {}): object => {
  const row: Record<string, unknown> = {
    v: 1, at: '2026-11-21T00:00:00.000Z',
    repo: 'ashlrai/phantom', number: pr, headSha: 'a'.repeat(40),
    state: 'triggered', findingsCount: 3, findingsSampled: 3,
    engine: 'devin', model: 'swe-2', family: 'cognition', seatId: 'seat-1',
    ...extra,
  };
  if (row['key'] === undefined) {
    row['key'] = `${String(row['repo']).toLowerCase()}#${String(row['number'])}@${String(row['headSha']).toLowerCase()}`;
  }
  return row;
};
/** A cross-review.jsonl kind:'review' row in the shape cross-review-run.ts appends (src/core/fleet/cross-review.ts). */
const crossReview = (pr: number, outcome: string, extra: Record<string, unknown> = {}): object => ({
  schemaVersion: 1, kind: 'review', at: '2026-11-21T00:00:00.000Z',
  repo: 'ashlrai/phantom', pr,
  prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`,
  reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
  producerPool: 'mac-a', producerFamily: 'openai',
  reviewerPool: 'mac-b', reviewerFamily: 'claude',
  outcome, reasons: [], failure: null, skippedFor: [], ...extra,
});
/** A fleet.launch-cost.v1 row in the shape contrib/mac/launch_cost.py appends (src/core/fleet/launch-cost.ts). */
const launchCostRow = (launchId: string, status: 'measured' | 'partial' | 'unknown', extra: Record<string, unknown> = {}): object => ({
  schema: 'fleet.launch-cost.v1', lane: 'alpha', launchId, startedAt: '2026-11-01T00:00:00Z',
  windowSeconds: 60, sampledSeconds: status === 'measured' ? 60 : 30, samples: status === 'measured' ? 60 : 6,
  peakProcesses: status === 'unknown' ? null : 4,
  meanCpuPercentOneCore: status === 'unknown' ? null : 12.5,
  peakCpuPercentOneCore: status === 'unknown' ? null : 40,
  status, ...extra,
});
/** A reward-signals.jsonl v1 row in the shape the reward-sync feed appends. */
const rewardRow = (jobId: string, merged: boolean, pctUsedDelta: number | null): object => ({
  v: 1, jobId, pool: 'codex-cmp', repo: 'ashlrai/phantom', merged,
  dispatchedAt: '2026-11-01T00:00:00.000Z', mergedAt: merged ? '2026-11-01T01:00:00.000Z' : null,
  timeToMergeMs: merged ? 3_600_000 : null, ciWallMs: 600_000,
  cost: { pool: 'codex-cmp', pctUsedStart: 10, pctUsedEnd: pctUsedDelta === null ? null : 10 + pctUsedDelta, pctUsedDelta, costUsd: null },
  recordedAt: '2026-11-01T02:00:00.000Z',
});

/** A merge-events.jsonl observation row in the fleet merge-latency shape (repo#pr keyed). */
const mergeEvent = (pr: number, type: string, extra: Record<string, unknown> = {}): object => ({
  repo: 'ashlrai/phantom', pr, type, at: '2026-11-21T00:00:00Z', ...extra,
});

/** A work-market.v1 route_decision row in the dispatcher's own shape. */
const marketDecision = (job: string, workClass: string, ts: number): object => ({
  schema: 'work-market.v1', event: 'route_decision', job,
  chosen_lane: 'alpha', preferred_lane: 'alpha', work_class: workClass,
  override: null, rejected_lanes: [], reason_codes: [], ts,
});

/** Current ledger event shape: state in `phase` (MERGED, CLOSED, or a non-terminal phase), route fields alongside. */
function event(job: string, lane: string, workClass: string, phase: string | null, extra: Record<string, unknown> = {}): object {
  return { job, lane, model: 'synthetic-model', tier: 'work', work_class: workClass, ...(phase ? { phase } : {}), ...extra };
}
const rows = (n: number, phase: string, lane: string, workClass: string): object[] =>
  Array.from({ length: n }, (_, i) => event(`synthetic-${phase}-${lane}-${workClass}-${i}`, lane, workClass, phase));
const merged = (n: number, lane = 'alpha', workClass = 'code'): object[] => rows(n, 'MERGED', lane, workClass);
const closed = (n: number, lane = 'alpha', workClass = 'code'): object[] => rows(n, 'CLOSED', lane, workClass);
const unknown = (n: number, lane = 'alpha', workClass = 'code'): object[] => rows(n, 'VERIFIED', lane, workClass);

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  logged = [];
  errored = [];
  const code = await cmdFleetRouterWeights(args);
  return { code, out: logged.join('\n'), err: errored.join('\n') };
}

/** The production path: `phm fleet router-weights ...` through cmdFleet and the generated registry. */
async function runFleet(args: string[]): Promise<{ code: number; out: string; err: string }> {
  logged = [];
  errored = [];
  const code = await cmdFleet(['router-weights', ...args]);
  return { code, out: logged.join('\n'), err: errored.join('\n') };
}

async function runJson(): Promise<{ code: number; report: any }> {
  const { code, out } = await run(['--runs-dir', runs, '--json']);
  return { code, report: JSON.parse(out) };
}

function listTree(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [`${path}/`, ...listTree(path)] : [path];
  }).sort();
}

describe('sufficient known evidence', () => {
  it('proposes a shift toward the merge rate, capped at maxShift, and reports advisory-only evidence', async () => {
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      schema: 'router.weight-proposals.v1', advisory_only: true, status: 'proposed', known_outcomes: 20,
      unknown_outcomes: 0, unclassified_outcomes: 0, bounds: { min_samples: 20, max_shift: 0.1 },
      source: { pr: 6794, head_sha: 'f9e484e87ec2d01f155cc280e818d2e98519dbe7' }, ledger: { state: 'read' },
    });
    // 20 of 20 merged targets 1.0 from the 0.5 baseline; the cap holds it at 0.6.
    expect(report.proposals).toEqual([expect.objectContaining({
      work_class: 'code', lane: 'alpha', status: 'proposed', reason: null, known_n: 20, baseline_weight: 0.5, proposed_weight: 0.6, shift: 0.1,
    })]);
    expect(Number.isNaN(Date.parse(report.as_of))).toBe(false);
  });

  it('moves downward when every known outcome is closed unmerged, and prints the same result in text', async () => {
    writeLedger(closed(20));
    expect((await runJson()).report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.4, shift: -0.1 });
    writeLedger(merged(20));
    const { code, out } = await run(['--runs-dir', runs]);
    expect(code).toBe(0);
    expect(out).toContain('status=proposed');
    expect(out).toContain('advisory-only: not applied to routing or weights.json');
    expect(out).toContain('code/alpha: proposed 0.5 -> 0.6 (known=20)');
  });
});

describe('unknown outcomes', () => {
  it('excludes merged:null outcomes from known evidence', async () => {
    writeLedger([...merged(19), ...unknown(10)]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ known_outcomes: 19, unknown_outcomes: 10 });
    expect(report.proposals[0]).toMatchObject({ status: 'refused', known_n: 19, proposed_weight: 0.5 });
  });

  it('proposes once 20 known outcomes exist, despite unknown ones', async () => {
    writeLedger([...merged(20), ...unknown(5)]);
    const { report } = await runJson();
    expect(report.unknown_outcomes).toBe(5);
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', known_n: 20, proposed_weight: 0.6 });
  });
});

describe('insufficient evidence', () => {
  it('refuses 19 known outcomes, leaves the baseline unchanged and says so', async () => {
    writeLedger(merged(19));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.status).toBe('insufficient-evidence');
    expect(report.proposals[0]).toMatchObject({ status: 'refused', reason: 'insufficient-evidence', known_n: 19, baseline_weight: 0.5, proposed_weight: 0.5, shift: 0 });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('status=insufficient-evidence');
    expect(out).toContain('insufficient evidence known=19 need=20; baseline 0.5 unchanged');
  });

  it('says so when the ledger is readable but holds no classified rows', async () => {
    writeFileSync(ledgerPath(), 'not json\n{"job":"synthetic-no-class","phase":"MERGED"}\n');
    const { code, out } = await run(['--runs-dir', runs]);
    expect(code).toBe(0);
    expect(out).toContain('insufficient evidence: no classified known outcomes');
  });
});

describe('isolation between work classes and lanes', () => {
  it('excludes unknown lane and class placeholders even at the proposal threshold', async () => {
    writeLedger([
      ...merged(20, 'unknown', 'code'),
      ...merged(20, 'alpha', 'UNKNOWN'),
      ...merged(20, 'alpha', 'code'),
    ]);

    const { report } = await runJson();
    expect(report).toMatchObject({ known_outcomes: 20, unclassified_outcomes: 40 });
    expect(report.proposals).toHaveLength(1);
    expect(report.proposals[0]).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, status: 'proposed' });
  });

  it('keeps each (work_class, lane) group separate and counts unclassified rows', async () => {
    writeLedger([
      ...merged(20, 'alpha', 'code'), ...merged(19, 'alpha', 'docs'), ...closed(20, 'beta', 'code'),
      event('synthetic-bad-class', 'alpha', 'bad class!', 'MERGED'), event('synthetic-no-lane', 'Ω', 'code', 'MERGED'),
    ]);
    const { report } = await runJson();
    expect(report.unclassified_outcomes).toBe(2);
    const byKey = Object.fromEntries(report.proposals.map((p: { work_class: string; lane: string }) => [`${p.work_class}/${p.lane}`, p]));
    expect(byKey['code/alpha']).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(byKey['code/beta']).toMatchObject({ status: 'proposed', proposed_weight: 0.4 });
    expect(byKey['docs/alpha']).toMatchObject({ status: 'refused', known_n: 19, proposed_weight: 0.5 });
    expect(report.proposals).toHaveLength(3);
  });
});

describe('pure proposal semantics', () => {
  const outcomesOf = (r: object[]): RouterOutcome[] => foldRouterOutcomes(r.map(x => JSON.stringify(x)).join('\n')).outcomes;

  it('clamps weights to [0, 1] and starts absent groups at 0.5', () => {
    const low = proposeRouterWeights(outcomesOf(closed(20)), { baselines: [{ work_class: 'code', lane: 'alpha', weight: 0.02 }] });
    expect(low.proposals[0]).toMatchObject({ baseline_weight: 0.02, proposed_weight: 0, shift: -0.02 });
    expect(proposeRouterWeights(outcomesOf(merged(20, 'gamma'))).proposals[0]).toMatchObject({ baseline_weight: 0.5, proposed_weight: 0.6 });
  });

  it('excludes reverted merges from the held-merge rate but keeps them known', () => {
    const held = outcomesOf(merged(10));
    const reverted = outcomesOf(Array.from({ length: 10 }, (_, i) =>
      event(`synthetic-pure-rev-${i}`, 'alpha', 'code', 'MERGED', { reverted: true })));
    const set = proposeRouterWeights([...held, ...reverted]);
    // 10 held of 20 known sits exactly on the 0.5 baseline: proposed, zero shift.
    expect(set.proposals[0]).toMatchObject({ known_n: 20, reverted_n: 10, proposed_weight: 0.5, shift: 0 });
  });

  it('rejects invalid tuning bounds, baselines and as_of timestamps', () => {
    const rows1 = outcomesOf(merged(1));
    for (const minSamples of [0, -1, 1.5, NaN]) expect(() => proposeRouterWeights(rows1, { minSamples })).toThrow(RangeError);
    for (const maxShift of [0, -0.1, 1.5, NaN, Infinity]) expect(() => proposeRouterWeights(rows1, { maxShift })).toThrow(RangeError);
    expect(() => proposeRouterWeights(rows1, { baselines: [{ work_class: 'code', lane: 'alpha', weight: 1.2 }] })).toThrow(RangeError);
    const pair = [{ work_class: 'code', lane: 'alpha', weight: 0.4 }, { work_class: 'code', lane: 'alpha', weight: 0.6 }];
    expect(() => proposeRouterWeights(rows1, { baselines: pair })).toThrow(RangeError);
  });
});

describe('work_class join from the work market', () => {
  // Production jobs.jsonl rows never carry work_class; the market's
  // route_decision journal is the only per-job class evidence. Without the
  // join every outcome reads unclassified and no proposal can ever form.
  const marketRows = (jobs: string[], workClass: string): object[] =>
    jobs.map((job, i) => marketDecision(job, workClass, 1_000 + i));

  it('classifies outcomes from route_decision rows and proposes per (work_class, lane)', async () => {
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-market-${i}`);
    // Lane and merge state come from jobs.jsonl; the class comes only from work-market.jsonl.
    writeLedger(jobs.map((job, i) => ({ job, lane: 'alpha', phase: 'MERGED', ts: `2026-11-0${(i % 9) + 1}T00:00:00Z` })));
    writeMarket(marketRows(jobs, 'bulk'));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', market_state: 'read', market_truncated: false,
      known_outcomes: 20, unclassified_outcomes: 0,
    });
    expect(report.proposals).toEqual([expect.objectContaining({
      work_class: 'bulk', lane: 'alpha', status: 'proposed', known_n: 20, proposed_weight: 0.6,
    })]);
  });

  it('keeps groups separate per market class and reports unclassified jobs without decisions', async () => {
    const bulk = Array.from({ length: 20 }, (_, i) => `synthetic-bulk-${i}`);
    const judgment = Array.from({ length: 20 }, (_, i) => `synthetic-judgment-${i}`);
    const undecided = 'synthetic-no-decision';
    writeLedger([
      ...bulk.map(job => ({ job, lane: 'alpha', phase: 'MERGED' })),
      ...judgment.map(job => ({ job, lane: 'beta', phase: 'CLOSED' })),
      { job: undecided, lane: 'alpha', phase: 'MERGED' },
    ]);
    writeMarket([
      ...marketRows(bulk, 'bulk'),
      ...marketRows(judgment, 'judgment'),
    ]);
    const { report } = await runJson();
    expect(report.unclassified_outcomes).toBe(1);
    const byKey = Object.fromEntries(report.proposals.map((p: { work_class: string; lane: string }) => [`${p.work_class}/${p.lane}`, p]));
    expect(byKey['bulk/alpha']).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(byKey['judgment/beta']).toMatchObject({ status: 'proposed', proposed_weight: 0.4 });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market=read');
  });

  it('reports market_state so a missing decision journal explains unclassified outcomes', async () => {
    // Production-shaped rows: no work_class on jobs.jsonl and no market file.
    writeLedger(Array.from({ length: 20 }, (_, i) => ({ job: `synthetic-nomarket-${i}`, lane: 'alpha', phase: 'MERGED' })));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ status: 'insufficient-evidence', market_state: 'missing', unclassified_outcomes: 20 });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market=missing');
    expect(out).toContain('market coverage: work-market.jsonl missing');
  });
});

describe('reverted merges', () => {
  const revertedRows = (n: number, lane = 'alpha', workClass = 'code'): object[] =>
    Array.from({ length: n }, (_, i) => event(`synthetic-rev-${lane}-${workClass}-${i}`, lane, workClass, 'MERGED', { reverted: true }));

  it('never counts a recorded revert as a held merge and reports reverted_n', async () => {
    writeLedger([...merged(15), ...revertedRows(5)]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    // 15 held of 20 known = 0.75, capped at +0.1; the 5 reverts stay visible.
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', known_n: 20, reverted_n: 5, proposed_weight: 0.6, shift: 0.1 });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('code/alpha: proposed 0.5 -> 0.6 (known=20 reverted=5)');
  });

  it('moves downward when every known merge was recorded as reverted', async () => {
    writeLedger(revertedRows(20));
    const { report } = await runJson();
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', known_n: 20, reverted_n: 20, proposed_weight: 0.4, shift: -0.1 });
  });

  it('folds revert events and stamps, not only the reverted boolean', async () => {
    writeLedger([
      ...merged(18),
      event('synthetic-ev-revert', 'alpha', 'code', 'MERGED'),
      { job: 'synthetic-ev-revert', event: 'revert' },
      event('synthetic-stamp-revert', 'alpha', 'code', 'MERGED'),
      { job: 'synthetic-stamp-revert', reverted_at: '2026-11-02T00:00:00Z' },
    ]);
    const { report } = await runJson();
    // 18 held of 20 known = 0.9, capped at +0.1; the two recorded reverts do not hold.
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', known_n: 20, reverted_n: 2, proposed_weight: 0.6 });
  });

  it('keeps explicit reverted:false merges in the held count', async () => {
    writeLedger([...merged(19), event('synthetic-held', 'alpha', 'code', 'MERGED', { reverted: false })]);
    const { report } = await runJson();
    expect(report.proposals[0]).toMatchObject({ known_n: 20, reverted_n: 0, proposed_weight: 0.6 });
  });
});

describe('outcome-quality evidence', () => {
  const spendPath = (): string => join(runs, 'metrics', 'api-spend.jsonl');
  const writeSpend = (rows: object[]): void => writeFileSync(spendPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const writeLaneScores = (passPowK: number): void => {
    const dir = join(root, 'ashlr', 'eval', 'passk');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lane-scores.json'), `${JSON.stringify({
      schema: 'eval.lane-scores.v1', generatedAt: '2026-11-19T00:00:00.000Z', reportId: 'synthetic-report', k: 3, trials: 60,
      lanes: [{ lane: 'alpha', model: 'synthetic-model', tasks: 20, trials: 60, passes: 45, pass1: 0.75, passPowK }],
    })}\n`);
  };
  const signaled = (n: number, lane: string, workClass: string, phase: string, extra: Record<string, unknown>): object[] =>
    Array.from({ length: n }, (_, i) => event(`synthetic-evq-${lane}-${workClass}-${phase}-${i}`, lane, workClass, phase, extra));

  it('folds recorded CI, review, cost, wall, merge-latency, token and passk signals per group with coverage counts', async () => {
    writeLaneScores(0.71);
    writeLedger([
      ...Array.from({ length: 10 }, (_, i) => event(`synthetic-evq-a-${i}`, 'alpha', 'code', 'MERGED', {
        ci_first_pass: i < 8,
        cost_usd: 1.5,
        wall_s: 100,
        ttm_s: 200 + i * 10,
        tokens_total: 1000 + i * 100,
      })),
      ...merged(10),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals).toHaveLength(1);
    // Evidence is advisory context: the held-merge weight is unchanged by it.
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(report.proposals[0].evidence).toEqual({
      ci_first_pass_known: 10,
      ci_first_pass_rate: 0.8,
      cross_review_known: 0,
      cross_review: null,
      review_load_known: 0,
      review_load: null,
      cost_known: 10,
      cost_usd_mean: 1.5,
      wall_known: 10,
      wall_s_mean: 100,
      ttm_known: 10,
      ttm_s_mean: 245,
      queue_wait_known: 0,
      queue_wait_s_mean: null,
      ci_wall_known: 0,
      ci_wall_s_mean: null,
      publish_wait_known: 0,
      publish_wait_s_mean: null,
      lane_blocked_known: 0,
      lane_blocked_reasons: null,
      tokens_known: 10,
      tokens_total_mean: 1450,
      token_mix_known: 0,
      token_fresh_input_share_mean: null,
      token_cache_read_share_mean: null,
      token_cache_write_share_mean: null,
      token_output_share_mean: null,
      passk_known: 20,
      passk_mean: 0.71,
      acus_known: 0,
      acus_mean: null,
      pool_pct_used_known: 0,
      pool_pct_used_mean: null,
      modeled_cost_known: 0,
      modeled_cost_usd_mean: null,
      launch_cost_known: 0,
      launch_cost_measured: 0,
      launch_peak_processes_mean: null,
      launch_cpu_pct_mean: null,
      launch_cpu_pct_peak_mean: null,
      launch_mem_free_known: 0,
      launch_mem_free_pct_mean: null,
      launch_swap_known: 0,
      launch_swap_gb_mean: null,
      launch_pressured: 0,
      launch_failures_known: 0,
      launch_fail_reasons: null,
      launch_fail_classes: null,
      launch_fail_actions: null,
      launch_fail_attempt_known: 0,
      launch_fail_attempt_mean: null,
      diff_files_known: 0,
      diff_files_mean: null,
      diff_lines_known: 0,
      diff_lines_mean: null,
      usage_missing_known: 0,
      lane_overrides_known: 0,
      lane_override_reasons: null,
      market_rejected_known: 0,
      market_rejected_reasons: null,
      market_decisions_known: 0,
      market_lane_known: 0,
      market_lane_agree: 0,
      market_lane_diverge: 0,
      market_lane_none: 0,
      market_lanes: null,
      market_preferred_known: 0,
      market_preferred: null,
      market_overrides_known: 0,
      market_override_reasons: null,
      market_reasons_known: 0,
      market_reasons: null,
      handoff_known: 0,
      handoff_triggers: null,
      provider_wall_known: 0,
      provider_wall_triggers: null,
      pool_known: 0,
      pool_kinds: null,
      pool_mem_free_known: 0,
      pool_mem_free_pct_mean: null,
      pool_swap_known: 0,
      pool_swap_gb_mean: null,
      pool_pressured: 0,
      dupcheck_known: 0,
      dupcheck_actions: null,
      dupcheck_tags: null,
      red_master_known: 0,
      red_master_unresolved: 0,
      red_master_minutes_to_fix_mean: null,
      merge_queue_known: 0,
      merge_queue_blocked_known: 0,
      merge_queue_blocked_reasons: null,
      merge_queue_check_failures_known: 0,
      merge_queue_required_check_failures_known: 0,
      merge_queue_checks_passed_known: 0,
      merge_queue_conflicts_known: 0,
      merge_queue_retries_known: 0,
      merge_queue_recuts_known: 0,
      repos_known: 0,
      repos: null,
      node_outcomes_known: 0,
      node_verdicts: null,
      session_pool_outcomes_known: 0,
      session_pool_verdicts: null,
      recovery_children_known: 0,
      recovery_reasons: null,
      spawned_recovery_known: 0,
      models_known: 20,
      models: [{ model: 'synthetic-model', jobs: 20 }],
      tiers_known: 20,
      tiers: [{ tier: 'work', jobs: 20 }],
      sublanes_known: 0,
      sublanes: null,
      batch_members_known: 0,
      batch_size_known: 0,
      batch_size_mean: null,
      areas_known: 0,
      areas: null,
      market_view_known: 0,
      market_view: null,
      experiment_arms_known: 0,
      experiment_arms: null,
      claimed_known: 0,
      task_hash_known: 0, task_hash_repeat_jobs: 0,
      prompt_hash_known: 0, prompt_hash_repeat_jobs: 0,
      rebase_hash_known: 0, rebase_hash_repeat_jobs: 0,
      base_sha_known: 0,
      publish_inferred: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('evidence ci_first_pass=0.8(10)');
    expect(out).toContain('cost_usd=1.5(10)');
    expect(out).toContain('wall_s=100(10)');
    expect(out).toContain('ttm_s=245(10)');
    expect(out).toContain('tokens_total=1450(10)');
    expect(out).toContain('passk=0.71(20)');
  });

  it('folds the recorded token breakdown into per-group mix shares with coverage counts', async () => {
    // The finish row's usage block — tokens_in/out/cache_read/cache_write
    // beside tokens_total — is the breakdown the token-mix outcome fold
    // already tallies per lane. The weight report carries the same
    // composition per (work_class, lane) group as advisory evidence: two
    // groups' equal token totals can be very different effective costs
    // when one is cache-read-dominated.
    writeLedger([
      // in=800 (400 cache-read + 100 cache-write → 300 fresh), out=200, total=1000:
      // fresh 0.3, cache_read 0.4, cache_write 0.1, output 0.2.
      ...Array.from({ length: 10 }, (_, i) => event(`synthetic-mix-a-${i}`, 'alpha', 'code', 'MERGED', {
        tokens_total: 1000, tokens_in: 800, tokens_out: 200, tokens_cache_read: 400, tokens_cache_write: 100,
      })),
      // in=500 (100 cache-read + 50 cache-write → 350 fresh), out=500, total=1000:
      // fresh 0.35, cache_read 0.1, cache_write 0.05, output 0.5.
      ...Array.from({ length: 10 }, (_, i) => event(`synthetic-mix-b-${i}`, 'alpha', 'code', 'MERGED', {
        tokens_total: 1000, tokens_in: 500, tokens_out: 500, tokens_cache_read: 100, tokens_cache_write: 50,
      })),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals).toHaveLength(1);
    // The weight still moves on held-merge rate alone; the mix is advisory.
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(report.proposals[0].evidence).toMatchObject({
      tokens_known: 20, tokens_total_mean: 1000,
      token_mix_known: 20,
      token_fresh_input_share_mean: 0.325,
      token_cache_read_share_mean: 0.25,
      token_cache_write_share_mean: 0.075,
      token_output_share_mean: 0.35,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('token_mix=20(fresh:0.325,cache_read:0.25,cache_write:0.075,output:0.35)');
  });

  it('keeps token-mix coverage honest: totals without a complete valid breakdown add no mix evidence', async () => {
    writeLedger([
      // Complete breakdowns.
      ...Array.from({ length: 20 }, (_, i) => event(`synthetic-mixok-${i}`, 'alpha', 'code', 'MERGED', {
        tokens_total: 1000, tokens_in: 800, tokens_out: 200, tokens_cache_read: 400, tokens_cache_write: 100,
      })),
      // tokens_total alone — the tokens-line meter's shape: coverage, no mix.
      ...Array.from({ length: 4 }, (_, i) => event(`synthetic-mixtotal-${i}`, 'alpha', 'code', 'MERGED', {
        tokens_total: 900,
      })),
      // Partial breakdown — tokens_out never recorded.
      event('synthetic-mixpartial', 'alpha', 'code', 'MERGED', {
        tokens_total: 1000, tokens_in: 800, tokens_cache_read: 400, tokens_cache_write: 100,
      }),
      // Inconsistent breakdown — the cache subsets exceed tokens_in, so
      // fresh input would go negative.
      event('synthetic-mixbad', 'alpha', 'code', 'MERGED', {
        tokens_total: 1000, tokens_in: 300, tokens_out: 700, tokens_cache_read: 400, tokens_cache_write: 100,
      }),
      // A negative component figure is not a recorded share.
      event('synthetic-mixneg', 'alpha', 'code', 'MERGED', {
        tokens_total: 1000, tokens_in: 800, tokens_out: -5, tokens_cache_read: 400, tokens_cache_write: 100,
      }),
      // A zero recorded total cannot normalize shares.
      event('synthetic-mixzero', 'alpha', 'code', 'MERGED', {
        tokens_total: 0, tokens_in: 0, tokens_out: 0, tokens_cache_read: 0, tokens_cache_write: 0,
      }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const e = report.proposals[0].evidence;
    // Every row recorded a tokens_total (even the zero), so tokens_known
    // covers all 28; only the 20 complete valid breakdowns join the mix.
    expect(e.tokens_known).toBe(28);
    expect(e).toMatchObject({
      token_mix_known: 20,
      token_fresh_input_share_mean: 0.3,
      token_cache_read_share_mean: 0.4,
      token_cache_write_share_mean: 0.1,
      token_output_share_mean: 0.2,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('token_mix=20(fresh:0.3,cache_read:0.4,cache_write:0.1,output:0.2)');
  });

  it('folds joined cross-review verdicts into group evidence as advisory tallies', async () => {
    // cross-review.jsonl verdicts join outcomes through each job's newest
    // unambiguous canonical PR claim — the same join merge_queue uses. The
    // tally is advisory review-gate context: it never feeds the held-merge
    // weight, and a job with no recorded verdict keeps cross_review_known at
    // its real coverage rather than counting as a non-verdict.
    const claim = (i: number, pr: number | null): object =>
      event(`synthetic-xr-${i}`, 'alpha', 'code', 'MERGED',
        pr === null ? {} : { pr_url: `https://github.com/ashlrai/phantom/pull/${pr}` });
    writeLedger([
      claim(0, 100), claim(1, 101), claim(2, 102), claim(3, 103),
      claim(4, 130), claim(5, 130),   // two jobs contest PR 130 -> ambiguous, joins nothing
      claim(6, 106),                  // claimed PR with no recorded review
      claim(7, null),                 // no PR claim at all
      ...merged(12).map((r, i) => event(`synthetic-xr-f-${i}`, 'alpha', 'code', 'MERGED')),
    ]);
    writeCrossReviews([
      crossReview(100, 'approve'),
      crossReview(101, 'reject'),
      crossReview(102, 'failed'),
      crossReview(103, 'skipped'),
      crossReview(130, 'approve'),    // ambiguous claim: joins neither job
      // A decision row is merge-action evidence, never a review verdict.
      { ...crossReview(104, 'approve'), kind: 'decision', action: 'enable-auto-merge' },
      'not json',                     // malformed rows never count
      crossReview(999, 'approve'),    // no outcome claims PR 999: joins nothing
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      cross_review_state: 'read', cross_review_truncated: false,
      known_outcomes: 20, unknown_outcomes: 0,
    });
    const p = report.proposals[0];
    expect(p).toMatchObject({ status: 'proposed', proposed_weight: 0.6, known_n: 20 });
    expect(p.evidence).toMatchObject({
      cross_review_known: 4,
      cross_review: { approve: 1, reject: 1, failed: 1, skipped: 1 },
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('cross_review=4(4)(approve:1,reject:1,failed:1,skipped:1)');
    expect(out).toContain('cross_review=read');
  });

  it('folds joined review-load observations into group evidence as advisory tallies', async () => {
    // review-signals.jsonl observations join outcomes through each job's
    // unambiguous canonical PR claim — the same join cross_review uses.
    // The tally is advisory producer-side load context: gate-state counts
    // plus the mean journaled findings count over observations that
    // recorded one — it never feeds the held-merge weight, and a job with
    // no recorded observation keeps review_load_known at its real
    // coverage rather than counting as a zero-finding review.
    const claim = (i: number, pr: number | null): object =>
      event(`synthetic-rl-${i}`, 'alpha', 'code', 'MERGED',
        pr === null ? {} : { pr_url: `https://github.com/ashlrai/phantom/pull/${pr}` });
    writeLedger([
      claim(0, 100), claim(1, 101), claim(2, 102), claim(3, 103),
      claim(4, 130), claim(5, 130),   // two jobs contest PR 130 -> ambiguous, joins nothing
      claim(6, 106),                  // claimed PR with no recorded observation
      claim(7, null),                 // no PR claim at all
      ...merged(12).map((r, i) => event(`synthetic-rl-f-${i}`, 'alpha', 'code', 'MERGED')),
    ]);
    writeReviewSignals([
      reviewSignal(100, { findingsCount: 2, findingsSampled: 2 }),
      reviewSignal(101, { findingsCount: 4, findingsSampled: 4 }),
      reviewSignal(102, { state: 'refused', reason: 'quota-exhausted', findingsCount: null, findingsSampled: 0 }),
      reviewSignal(103, { findingsCount: null, findingsSampled: 0 }),  // fetch failed: findings unknown
      reviewSignal(130),               // ambiguous claim: joins neither job
      reviewSignal(999),               // no outcome claims PR 999: joins nothing
      'not json',                      // malformed rows never count
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      review_signal_state: 'read', review_signal_truncated: false,
      known_outcomes: 20, unknown_outcomes: 0,
    });
    const p = report.proposals[0];
    expect(p).toMatchObject({ status: 'proposed', proposed_weight: 0.6, known_n: 20 });
    expect(p.evidence).toMatchObject({
      review_load_known: 4,
      review_load: { triggered: 3, refused: 1, findings_mean: 3 },
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('review_load=4(triggered:3,refused:1,findings:3)');
    expect(out).toContain('review_signal=read');
  });

  it('reports review_load null and review_signal_state when the observation ledger was not read', async () => {
    // No review-signals.jsonl: observation coverage is unknown, so the
    // tally reads 0/null — never an empty list claiming no reviews were
    // observed — and the state field names the ledger's health.
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ review_signal_state: 'missing', review_signal_truncated: false });
    expect(report.proposals[0].evidence).toMatchObject({ review_load_known: 0, review_load: null });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('review_load=');
    expect(out).toContain('review-signal coverage: review-signals.jsonl missing; no review-load observations joined');
    expect(out).toContain('review_signal=missing');
  });

  it('folds queue-admission wait into group evidence with coverage counts', async () => {
    // Each job: enqueue at T0, launch at T0+wait, then a MERGED verdict row
    // carrying the group classification. queue_wait_s joins only the known
    // cohort, like wall_s and ttm_s — a job with no recorded arrival stays
    // out of the coverage count rather than counting as zero.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-qw-${i}`);
    const t0 = Date.parse('2026-11-20T00:00:00Z');
    writeLedger([
      ...jobs.flatMap((job, i) => [
        { job, event: 'enqueue', ts: new Date(t0).toISOString() },
        { job, event: 'launch', lane: 'alpha', ts: new Date(t0 + (i + 1) * 10_000).toISOString() },
        event(job, 'alpha', 'code', 'MERGED'),
      ]),
      // An unrecorded-arrival outcome in the same group keeps coverage at 20,
      // never inflating it with a fabricated zero wait.
      event('synthetic-qw-noarr', 'alpha', 'code', 'MERGED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 21 });
    // waits are 10s..200s over the 20 boundary-carrying jobs -> mean 105s.
    expect(p.evidence.queue_wait_known).toBe(20);
    expect(p.evidence.queue_wait_s_mean).toBe(105);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('queue_wait_s=105(20)');
  });

  it('folds CI wall seconds into group evidence with coverage counts', async () => {
    // Each job: ci_start at T0, ci_complete at T0+wall, then a MERGED
    // verdict row carrying the group classification. ci_wall_s joins only
    // the known cohort under the exactly-one-pair rule — a job whose
    // boundaries are missing, reversed or repeated stays out of the
    // coverage count rather than counting as zero.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-cw-${i}`);
    const t0 = Date.parse('2026-11-20T00:00:00Z');
    writeLedger([
      ...jobs.flatMap((job, i) => [
        { job, event: 'ci_start', ts: new Date(t0).toISOString() },
        { job, event: 'ci_complete', ts: new Date(t0 + (i + 1) * 30_000).toISOString() },
        event(job, 'alpha', 'code', 'MERGED'),
      ]),
      // An ambiguous re-run pair keeps the job out of coverage entirely.
      { job: 'synthetic-cw-rerun', event: 'ci_start', ts: new Date(t0).toISOString() },
      { job: 'synthetic-cw-rerun', event: 'ci_complete', ts: new Date(t0 + 60_000).toISOString() },
      { job: 'synthetic-cw-rerun', event: 'ci_start', ts: new Date(t0 + 120_000).toISOString() },
      { job: 'synthetic-cw-rerun', event: 'ci_complete', ts: new Date(t0 + 180_000).toISOString() },
      event('synthetic-cw-rerun', 'alpha', 'code', 'MERGED'),
      // An unpaired boundary likewise never fabricates a duration.
      { job: 'synthetic-cw-open', event: 'ci_start', ts: new Date(t0).toISOString() },
      event('synthetic-cw-open', 'alpha', 'code', 'MERGED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 22 });
    // walls are 30s..600s over the 20 paired jobs -> mean 315s.
    expect(p.evidence.ci_wall_known).toBe(20);
    expect(p.evidence.ci_wall_s_mean).toBe(315);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('ci_wall_s=315(20)');
  });

  it('folds publish-station wait into group evidence with coverage counts', async () => {
    // Each job: finish at T0, publish at T0+wait, then a MERGED verdict row
    // carrying the group classification. publish_wait_s joins only the
    // known cohort under the exactly-one-pair rule — a job whose
    // boundaries are missing, repeated or reversed stays out of the
    // coverage count rather than counting as zero.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-pw-${i}`);
    const t0 = Date.parse('2026-11-20T00:00:00Z');
    writeLedger([
      ...jobs.flatMap((job, i) => [
        { job, event: 'finish', ts: new Date(t0).toISOString() },
        { job, event: 'publish', ts: new Date(t0 + (i + 1) * 30_000).toISOString() },
        event(job, 'alpha', 'code', 'MERGED'),
      ]),
      // A retried attempt's second finish keeps the job out of coverage.
      { job: 'synthetic-pw-retry', event: 'finish', ts: new Date(t0).toISOString() },
      { job: 'synthetic-pw-retry', event: 'finish', ts: new Date(t0 + 60_000).toISOString() },
      { job: 'synthetic-pw-retry', event: 'publish', ts: new Date(t0 + 90_000).toISOString() },
      event('synthetic-pw-retry', 'alpha', 'code', 'MERGED'),
      // A job that never published likewise never fabricates a duration.
      { job: 'synthetic-pw-open', event: 'finish', ts: new Date(t0).toISOString() },
      event('synthetic-pw-open', 'alpha', 'code', 'MERGED'),
      { job: 'synthetic-pw-undated', event: 'finish', ts: new Date(t0).toISOString() },
      { job: 'synthetic-pw-undated', event: 'publish', ts: new Date(t0 + 900_000).toISOString() },
      { job: 'synthetic-pw-undated', event: 'publish' },
      event('synthetic-pw-undated', 'alpha', 'code', 'MERGED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 23 });
    // waits are 30s..600s over the 20 paired jobs -> mean 315s.
    expect(p.evidence.publish_wait_known).toBe(20);
    expect(p.evidence.publish_wait_s_mean).toBe(315);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('publish_wait_s=315(20)');
  });

  it('withholds publish timing when a boundary has conflicting timestamp aliases', async () => {
    const finish = '2026-11-20T00:00:00Z';
    const publish = '2026-11-20T00:02:00Z';
    const conflict = '2026-11-20T00:01:00Z';
    const cases = [
      { job: 'agree', finishAlias: finish, publishAlias: publish },
      { job: 'finish-conflict', finishAlias: conflict, publishAlias: publish },
      { job: 'publish-conflict', finishAlias: finish, publishAlias: conflict },
    ];
    writeLedger(cases.flatMap(({ job, finishAlias, publishAlias }) => [
      { job, event: 'finish', ts: finish, timestamp: finishAlias },
      { job, outcome: 'PUBLISHED', ts: publish, at: publishAlias },
      event(job, 'alpha', 'code', 'MERGED'),
    ]));

    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0]).toMatchObject({
      known_n: 3,
      evidence: { publish_wait_known: 1, publish_wait_s_mean: 120 },
    });
  });

  it('withholds CI and publish timings across batch claims, including reward fallback', async () => {
    const cases = [
      { job: 'claim-before', ts: '2026-11-19T23:59:00Z' },
      { job: 'claim-at-start', ts: '2026-11-20T00:00:00Z' },
      { job: 'claim-inside', ts: '2026-11-20T00:01:00Z' },
      { job: 'claim-at-end', ts: '2026-11-20T00:02:00Z' },
      { job: 'claim-undated' },
      { job: 'claim-after', ts: '2026-11-20T00:03:00Z' },
    ];
    writeLedger(cases.flatMap(({ job, ts }) => [
      { job, event: 'ci_start', ts: '2026-11-20T00:00:00Z' },
      { job, event: 'finish', ts: '2026-11-20T00:00:00Z' },
      { job, event: 'batch_claim', ts },
      { job, event: 'ci_complete', ts: '2026-11-20T00:02:00Z' },
      { job, event: 'publish', ts: '2026-11-20T00:02:00Z' },
      event(job, 'alpha', 'code', 'MERGED'),
    ]));
    writeRewardSignals(cases.map(({ job }) => rewardRow(job, true, null)));

    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0]).toMatchObject({
      known_n: cases.length,
      evidence: {
        ci_wall_known: 2,
        ci_wall_s_mean: 120,
        publish_wait_known: 2,
        publish_wait_s_mean: 120,
      },
    });
  });

  it('folds dispatch lane overrides into group evidence with reason tallies', async () => {
    // Each overridden job claims off its hint before its merge verdict; the
    // tally counts known-cohort outcomes only, like every other signal.
    const claim = (job: string, lane: string, hint: string, reason: string): object =>
      ({ job, event: 'claim', lane, lane_hint: hint, lane_override: reason });
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-ov-${i}`);
    writeLedger([
      ...jobs.flatMap((job, i) => [
        ...(i < 6 ? [claim(job, 'alpha', i < 4 ? 'codex-personal' : 'devin', i < 4 ? 'resource_fit' : 'batch_session')] : []),
        event(job, 'alpha', 'code', 'MERGED'),
      ]),
      // An unknown-cohort override stays out of the known group's tally.
      claim('synthetic-ov-unq', 'alpha', 'devin', 'batch_session'),
      event('synthetic-ov-unq', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20 });
    expect(p.evidence.lane_overrides_known).toBe(6);
    expect(p.evidence.lane_override_reasons).toEqual([
      { reason: 'resource_fit', jobs: 4 },
      { reason: 'batch_session', jobs: 2 },
    ]);
    // Advisory context only: the held-merge weight math never reads it.
    expect(p.proposed_weight).toBe(0.6);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('lane_overrides=6(resource_fit:4,batch_session:2)');
  });

  it('folds recorded batch-session membership and size into group evidence', async () => {
    // dispatchd's batcher runs members inside a shared RQ-BATCH-* session:
    // the member's batch_claim receipt carries the session id and the
    // wrapper's own launch/finish rows record its member count. The
    // known cohort's batched share and session-size dose are advisory
    // evidence — a merge rate built partly on batched work reads
    // differently than one built on solo dispatches. A member whose
    // session rows never recorded a size still counts as batched, and a
    // later solo claim clears membership like every other batch receipt.
    const SIZED = 'RQ-BATCH-syn0002';
    const UNSIZED = 'RQ-BATCH-syn0003';
    writeLedger([
      ...merged(18),
      { job: SIZED, event: 'launch', lane: 'alpha', batch_size: 4 },
      { job: SIZED, event: 'finish', lane: 'alpha', batch_size: 4, wall_s: 900 },
      ...[0, 1, 2, 3].map(i => ({ job: `synthetic-batchm-${i}`, event: 'batch_claim', batch: SIZED, lane: 'alpha', tier: 'work' })),
      ...[0, 1, 2, 3].map(i => event(`synthetic-batchm-${i}`, 'alpha', 'code', 'MERGED')),
      // Membership without a recorded session size: batch_claim only.
      { job: 'synthetic-batchm-unsized', event: 'batch_claim', batch: UNSIZED, lane: 'alpha', tier: 'work' },
      event('synthetic-batchm-unsized', 'alpha', 'code', 'MERGED'),
      // Claimed into a batch then re-dispatched solo: the later claim
      // clears membership, so the job reads as solo work.
      { job: 'synthetic-batchm-cleared', event: 'batch_claim', batch: UNSIZED, lane: 'alpha', tier: 'work' },
      { job: 'synthetic-batchm-cleared', event: 'claim', lane: 'alpha', tier: 'work', work_class: 'code' },
      event('synthetic-batchm-cleared', 'alpha', 'code', 'MERGED'),
      // An unknown-cohort member stays out of the known group's tally.
      { job: 'synthetic-batchm-unq', event: 'batch_claim', batch: SIZED, lane: 'alpha', tier: 'work' },
      event('synthetic-batchm-unq', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 24 });
    expect(p.evidence).toMatchObject({
      batch_members_known: 5,
      batch_size_known: 4,
      batch_size_mean: 4,
    });
    // Advisory context only: the held-merge weight math never reads it.
    expect(p.proposed_weight).toBe(0.6);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('batch=5(sized:4,size_mean:4)');
  });

  it('tallies the batch claim source-area label into group evidence', async () => {
    // The member's batch_claim receipt carries the shared batch's
    // area_of label — the code surface the batch targeted — beside the
    // session id. The known cohort's area mix is advisory evidence: a
    // merge rate built on src/core/router batches reads differently
    // than one spread across the tree. A later solo claim clears the
    // label like every other claim-scoped receipt, the outcome fold
    // drops malformed labels before they reach the tally, and an
    // unknown-cohort member stays out of the known group's count.
    const BATCH = 'RQ-BATCH-syn0004';
    const members: Array<[string, string]> = [
      ['synthetic-area-a', 'src/core/router'],
      ['synthetic-area-b', 'src/core/router'],
      ['synthetic-area-c', 'family:FLEET'],
      ['synthetic-area-d', 'test/core'],
    ];
    writeLedger([
      ...merged(18),
      ...members.map(([job, area]) => ({ job, event: 'batch_claim', batch: BATCH, area, lane: 'alpha', tier: 'work' })),
      ...members.map(([job]) => event(job, 'alpha', 'code', 'MERGED')),
      // A malformed label never survives the outcome fold's area shape:
      // the claim still counts as batched, the area tally not.
      { job: 'synthetic-area-bad', event: 'batch_claim', batch: BATCH, area: 'not a label!!', lane: 'alpha', tier: 'work' },
      event('synthetic-area-bad', 'alpha', 'code', 'MERGED'),
      // Claimed into a batch then re-dispatched solo: the later claim
      // clears the label, so the job reads as unlabeled work.
      { job: 'synthetic-area-cleared', event: 'batch_claim', batch: BATCH, area: 'src/cli', lane: 'alpha', tier: 'work' },
      { job: 'synthetic-area-cleared', event: 'claim', lane: 'alpha', tier: 'work', work_class: 'code' },
      event('synthetic-area-cleared', 'alpha', 'code', 'MERGED'),
      // An unknown-cohort member stays out of the known group's tally.
      { job: 'synthetic-area-unq', event: 'batch_claim', batch: BATCH, area: 'src/core/improve', lane: 'alpha', tier: 'work' },
      event('synthetic-area-unq', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 24 });
    expect(p.evidence).toMatchObject({
      batch_members_known: 5,
      areas_known: 4,
      areas: [
        { area: 'src/core/router', jobs: 2 },
        { area: 'family:FLEET', jobs: 1 },
        { area: 'test/core', jobs: 1 },
      ],
    });
    // Advisory context only: the held-merge weight math never reads it.
    expect(p.proposed_weight).toBe(0.6);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('areas=4(src/core/router:2,family:FLEET:1,test/core:1)');
  });

  it('folds the market\'s recorded lane view into group evidence with per-signal coverage', async () => {
    // The newest route_decision's ranking_inputs[lane] is the lane_view()
    // snapshot choose() sorted the eligible lanes on at decision time —
    // decision-time market evidence about the executor behind each
    // outcome's merge verdict. The known cohort's recorded views tally
    // per signal with their own coverage: a view whose entry parsed
    // without a figure counts toward market_view_known but no signal
    // cell, and a job whose decision never named its lane stays
    // uncounted — coverage, never zero-filled.
    const fullView = (running: number, target: number, extra: Record<string, unknown>): Record<string, unknown> => ({
      running, target, empty_rate: 0.2, yield_rate: 0.7, latency_s: 300,
      cost_class: 'included', posture: 'balanced', ...extra,
    });
    const jobs = merged(20);
    const decisionWithView = (job: string, i: number): object => {
      // Ten jobs read a half-utilized included lane, eight a saturated
      // metered one; job 18's entry parsed with only empty_rate; job
      // 19's decision named beta, never alpha — its market_view stays
      // null like every other unrecorded signal.
      const ranking_inputs = i < 10 ? { alpha: fullView(2, 4, {}) }
        : i < 18 ? { alpha: fullView(4, 4, { empty_rate: 0.4, yield_rate: 0.3, latency_s: 600, cost_class: 'metered', posture: 'preserve' }) }
        : i === 18 ? { alpha: { empty_rate: 0.5 } }
        : { beta: fullView(1, 4, {}) };
      return { ...marketDecision(job, 'code', 1_000 + i), ranking_inputs };
    };
    // An unknown-cohort job carrying a recorded view stays out of the
    // known group's tally like every other evidence signal.
    writeMarket([
      ...jobs.map((row, i) => decisionWithView(String((row as { job: string }).job), i)),
      { ...marketDecision('synthetic-view-unq', 'code', 2_000), ranking_inputs: { alpha: fullView(4, 4, {}) } },
    ]);
    writeLedger([...jobs, event('synthetic-view-unq', 'alpha', 'code', 'VERIFIED')]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20 });
    expect(p.evidence.market_view_known).toBe(19);
    expect(p.evidence.market_view).toEqual({
      // utilization derives running/max(1,target): 10 jobs at 0.5, 8 at 1.
      utilization_known: 18, utilization_mean: 0.722222,
      // empty_rate adds job 18's lone recorded figure: (10*0.2 + 8*0.4 + 0.5)/19.
      empty_rate_known: 19, empty_rate_mean: 0.3,
      yield_rate_known: 18, yield_rate_mean: 0.522222,
      latency_known: 18, latency_s_mean: 433.333333,
      postures: [{ posture: 'balanced', jobs: 10 }, { posture: 'preserve', jobs: 8 }],
      cost_classes: [{ cost_class: 'included', jobs: 10 }, { cost_class: 'metered', jobs: 8 }],
    });
    // Advisory context only: the held-merge weight math never reads it.
    expect(p.proposed_weight).toBe(0.6);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market_view=19(');
    expect(out).toContain('postures:balanced:10,preserve:8');
    expect(out).toContain('cost_classes:included:10,metered:8');
  });

  it('tallies recorded experiment (ab, arm) labels into per-group composition evidence', async () => {
    // The router-queue line's ab=/arm= attributes — the TERRA-AB-1
    // experiment vocabulary dispatchd's metric() stamps on every
    // jobs.jsonl row — join as o.ab/o.arm. A group's held-merge rate
    // pooling an experiment's control and treatment arms reads
    // differently than a single-arm cohort, so the (ab, arm) pair
    // tallies per cell with the missing half null, most jobs first —
    // the same honest key foldExperimentArms uses.
    writeLedger([
      ...Array.from({ length: 12 }, (_, i) => event(`synthetic-exp-t-${i}`, 'alpha', 'code', 'MERGED', { ab: 'TERRA-AB-1', arm: 'treatment' })),
      ...Array.from({ length: 8 }, (_, i) => event(`synthetic-exp-c-${i}`, 'alpha', 'code', 'MERGED', { ab: 'TERRA-AB-1', arm: 'control' })),
      // An arm recorded without its experiment tag keeps its own cell
      // with ab null; an experiment tag without an arm word likewise.
      event('synthetic-exp-armonly', 'alpha', 'code', 'MERGED', { arm: 'treatment' }),
      event('synthetic-exp-abonly', 'alpha', 'code', 'MERGED', { ab: 'TERRA-AB-1' }),
      // A label outside the bounded job-tag shape never joins — the
      // outcome fold skips it, so the row's valid arm still tallies
      // under a null-ab cell rather than recording raw text.
      event('synthetic-exp-bad', 'alpha', 'code', 'MERGED', { ab: 'bad label!', arm: 'treatment' }),
      // merged:null outcomes stay out of the known cohort's tally.
      event('synthetic-exp-unknown', 'alpha', 'code', 'VERIFIED', { ab: 'TERRA-AB-1', arm: 'treatment' }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 23 });
    expect(p.evidence).toMatchObject({
      experiment_arms_known: 23,
      experiment_arms: [
        { ab: 'TERRA-AB-1', arm: 'treatment', jobs: 12 },
        { ab: 'TERRA-AB-1', arm: 'control', jobs: 8 },
        { ab: null, arm: 'treatment', jobs: 2 },
        { ab: 'TERRA-AB-1', arm: null, jobs: 1 },
      ],
    });
    // Advisory context only: the held-merge weight math never reads it.
    expect(p.proposed_weight).toBe(0.6);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('experiment_arms=23(TERRA-AB-1/treatment:12,TERRA-AB-1/control:8,-/treatment:2,TERRA-AB-1/-:1)');
  });

  it('folds recorded launch-failure receipts into resolved-cohort group evidence', async () => {
    // dispatchd's launch_failed rows are attempt evidence the outcome
    // fold keeps newest-wins without a later successful launch
    // superseding them, so a job that merged after burning launch
    // attempts still carries the recorded death — the launch churn the
    // group's held-merge tally otherwise hides. The unknown cohort
    // already tallies the same receipt family; the resolved cohort now
    // shows which of its merges rest on churned launches, with the
    // receipt's recorded attempt depth as the retry figure.
    const launchRow = (job: string, extra: Record<string, unknown>): object =>
      ({ job, lane: 'alpha', work_class: 'code', event: 'launch_failed', ...extra });
    writeLedger([
      // Four merged jobs carrying launch_failed receipts; lf-0's newer
      // receipt supersedes its earlier one wholesale (attempt 2 stands).
      ...Array.from({ length: 4 }, (_, i) => event(`synthetic-lf-${i}`, 'alpha', 'code', 'MERGED')),
      launchRow('synthetic-lf-0', { reason: 'provider_unavailable', class: 'retryable', action: 'retry', attempt: 1 }),
      launchRow('synthetic-lf-0', { reason: 'provider_unavailable', class: 'retryable', action: 'retry', attempt: 2 }),
      launchRow('synthetic-lf-1', { reason: 'provider_unavailable', class: 'retryable', action: 'retry', attempt: 1 }),
      launchRow('synthetic-lf-2', { reason: 'authentication', class: 'permanent', action: 'give_up', attempt: 3 }),
      // A receipt missing its class word still tallies the job, its
      // reason and its action — never a guessed class.
      launchRow('synthetic-lf-3', { reason: 'launch_timeout', action: 'retry', attempt: 1 }),
      // Clean first-try merges carry no receipt and no churn evidence.
      ...merged(16),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals).toHaveLength(1);
    // Advisory context only: the held-merge weight math never reads it.
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(report.proposals[0].evidence).toMatchObject({
      launch_failures_known: 4,
      launch_fail_reasons: [
        { reason: 'provider_unavailable', jobs: 2 },
        { reason: 'authentication', jobs: 1 },
        { reason: 'launch_timeout', jobs: 1 },
      ],
      launch_fail_classes: [
        { class: 'retryable', jobs: 2 },
        { class: 'permanent', jobs: 1 },
      ],
      launch_fail_actions: [
        { action: 'retry', jobs: 3 },
        { action: 'give_up', jobs: 1 },
      ],
      launch_fail_attempt_known: 4,
      launch_fail_attempt_mean: 1.75,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('launch_fail=4(');
    expect(out).toContain('reasons:provider_unavailable:2,authentication:1,launch_timeout:1');
    expect(out).toContain('classes:retryable:2,permanent:1');
    expect(out).toContain('actions:retry:3,give_up:1');
    expect(out).toContain('attempt_mean:1.75(4)');
  });

  it('keeps launch-failure evidence null with zero coverage on a clean cohort', async () => {
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report.proposals[0].evidence).toMatchObject({
      launch_failures_known: 0,
      launch_fail_reasons: null,
      launch_fail_classes: null,
      launch_fail_actions: null,
      launch_fail_attempt_known: 0,
      launch_fail_attempt_mean: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('launch_fail=');
  });

  it('keeps unrecorded signals null with zero coverage, never zero', async () => {
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report.proposals[0].evidence).toEqual({
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cross_review_known: 0, cross_review: null,
      review_load_known: 0, review_load: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      ttm_known: 0, ttm_s_mean: null,
      queue_wait_known: 0, queue_wait_s_mean: null,
      ci_wall_known: 0, ci_wall_s_mean: null,
      publish_wait_known: 0, publish_wait_s_mean: null,
      lane_blocked_known: 0, lane_blocked_reasons: null,
      tokens_known: 0, tokens_total_mean: null,
      token_mix_known: 0,
      token_fresh_input_share_mean: null, token_cache_read_share_mean: null,
      token_cache_write_share_mean: null, token_output_share_mean: null,
      passk_known: 0, passk_mean: null,
      acus_known: 0, acus_mean: null,
      pool_pct_used_known: 0, pool_pct_used_mean: null,
      modeled_cost_known: 0, modeled_cost_usd_mean: null,
      launch_cost_known: 0, launch_cost_measured: 0,
      launch_peak_processes_mean: null, launch_cpu_pct_mean: null, launch_cpu_pct_peak_mean: null,
      launch_mem_free_known: 0, launch_mem_free_pct_mean: null,
      launch_swap_known: 0, launch_swap_gb_mean: null, launch_pressured: 0,
      launch_failures_known: 0, launch_fail_reasons: null, launch_fail_classes: null,
      launch_fail_actions: null, launch_fail_attempt_known: 0, launch_fail_attempt_mean: null,
      diff_files_known: 0, diff_files_mean: null,
      diff_lines_known: 0, diff_lines_mean: null,
      usage_missing_known: 0,
      lane_overrides_known: 0, lane_override_reasons: null,
      market_rejected_known: 0, market_rejected_reasons: null,
      market_decisions_known: 0, market_lane_known: 0, market_lane_agree: 0,
      market_lane_diverge: 0, market_lane_none: 0, market_lanes: null,
      market_preferred_known: 0, market_preferred: null,
      market_overrides_known: 0, market_override_reasons: null,
      market_reasons_known: 0, market_reasons: null,
      handoff_known: 0, handoff_triggers: null,
      provider_wall_known: 0, provider_wall_triggers: null,
      pool_known: 0, pool_kinds: null,
      pool_mem_free_known: 0, pool_mem_free_pct_mean: null,
      pool_swap_known: 0, pool_swap_gb_mean: null, pool_pressured: 0,
      dupcheck_known: 0, dupcheck_actions: null, dupcheck_tags: null,
      red_master_known: 0, red_master_unresolved: 0, red_master_minutes_to_fix_mean: null,
      merge_queue_known: 0, merge_queue_blocked_known: 0, merge_queue_blocked_reasons: null,
      merge_queue_check_failures_known: 0, merge_queue_required_check_failures_known: 0,
      merge_queue_checks_passed_known: 0, merge_queue_conflicts_known: 0,
      merge_queue_retries_known: 0, merge_queue_recuts_known: 0,
      repos_known: 0, repos: null,
      node_outcomes_known: 0, node_verdicts: null,
      session_pool_outcomes_known: 0, session_pool_verdicts: null,
      recovery_children_known: 0, recovery_reasons: null, spawned_recovery_known: 0,
      models_known: 20, models: [{ model: 'synthetic-model', jobs: 20 }],
      tiers_known: 20, tiers: [{ tier: 'work', jobs: 20 }],
      sublanes_known: 0, sublanes: null,
      batch_members_known: 0, batch_size_known: 0, batch_size_mean: null,
      areas_known: 0, areas: null,
      market_view_known: 0, market_view: null,
      experiment_arms_known: 0, experiment_arms: null,
      claimed_known: 0,
      task_hash_known: 0, task_hash_repeat_jobs: 0,
      prompt_hash_known: 0, prompt_hash_repeat_jobs: 0,
      rebase_hash_known: 0, rebase_hash_repeat_jobs: 0,
      base_sha_known: 0,
      publish_inferred: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('ci_first_pass=');
    expect(out).not.toContain('ttm_s=');
    expect(out).not.toContain('tokens_total=');
  });

  it('counts spend-derived costs and never folds signals from the unknown cohort', async () => {
    const mergedJobs = Array.from({ length: 20 }, (_, i) => `synthetic-spend-${i}`);
    writeLedger([
      ...mergedJobs.map(job => ({ job, lane: 'alpha', model: 'synthetic-model', work_class: 'code', phase: 'MERGED' })),
      ...signaled(5, 'alpha', 'code', 'VERIFIED', { ci_first_pass: true, cost_usd: 9 }),
    ]);
    writeSpend(mergedJobs.slice(0, 4).map((job, i) => ({ job, cost_usd: 2 + i })));
    const { report } = await runJson();
    expect(report.unknown_outcomes).toBe(5);
    const p = report.proposals[0];
    expect(p.known_n).toBe(20);
    expect(p.evidence.cost_known).toBe(4);
    expect(p.evidence.cost_usd_mean).toBe(3.5);
    // The VERIFIED rows carried ci_first_pass/cost signals but merged:null keeps them out of every group.
    expect(p.evidence.ci_first_pass_known).toBe(0);
    expect(p.evidence.ci_first_pass_rate).toBeNull();
  });

  it('keeps evidence per group and reports it on refused groups too', async () => {
    writeLedger([
      ...signaled(20, 'alpha', 'code', 'MERGED', { ci_first_pass: true }),
      ...signaled(19, 'beta', 'docs', 'MERGED', {}),
    ]);
    const { report } = await runJson();
    const byKey = Object.fromEntries(report.proposals.map((p: { work_class: string; lane: string }) => [`${p.work_class}/${p.lane}`, p]));
    expect(byKey['code/alpha'].evidence.ci_first_pass_rate).toBe(1);
    expect(byKey['code/alpha'].evidence.ci_first_pass_known).toBe(20);
    expect(byKey['docs/beta'].status).toBe('refused');
    expect(byKey['docs/beta'].evidence).toMatchObject({
      ci_first_pass_known: 0, ci_first_pass_rate: null, cost_known: 0, cost_usd_mean: null,
    });
  });

  it('folds ACU spend, diff size and usage-gap coverage into group evidence and set tallies', async () => {
    const finishRowLike = (job: string, extra: Record<string, unknown>): object =>
      ({ job, lane: 'alpha', work_class: 'code', event: 'finish', ...extra });
    // dispatchd's finish rows carry the job_usage block (acus, token
    // breakdown, usage_source/usage_missing) and job_diff_metrics — the
    // devin lane's only recorded spend is ACU, never USD.
    writeLedger([
      ...Array.from({ length: 10 }, (_, i) => event(`synthetic-usage-a-${i}`, 'devin', 'code', 'MERGED', {
        acus: 1 + i * 0.5, diff_files: 4 + i, diff_lines: 100 + i * 10,
        usage_source: 'devin-sessions-db',
      })),
      ...Array.from({ length: 10 }, (_, i) => event(`synthetic-usage-b-${i}`, 'devin', 'code', 'MERGED', {
        usage_missing: i < 4 ? 'devin-usage-not-reported' : 'devin-usage-incomplete',
        usage_source: i < 4 ? null : 'tokens-line',
      })),
      // An unclassified outcome still tallies its usage labels — capture
      // completeness is not merge evidence.
      { job: 'synthetic-usage-unc', lane: 'devin', phase: 'MERGED', usage_missing: 'devin-session-db-missing' },
      // Unknown-cohort finishes tally the same way.
      finishRowLike('synthetic-usage-unq', { usage_missing: 'tokens-line-not-in-log' }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ known_outcomes: 20, unknown_outcomes: 1, unclassified_outcomes: 1 });
    expect(report.proposals).toHaveLength(1);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'devin', known_n: 20, status: 'proposed' });
    expect(p.evidence).toMatchObject({
      acus_known: 10, acus_mean: 3.25,
      diff_files_known: 10, diff_files_mean: 8.5,
      diff_lines_known: 10, diff_lines_mean: 145,
      usage_missing_known: 10,
    });
    // usage_missing/usage_sources tally every folded outcome: 10 group B
    // gaps + 1 unclassified + 1 unknown-cohort finish.
    expect(report.usage_missing).toEqual([
      { usage_missing: 'devin-usage-incomplete', jobs: 6 },
      { usage_missing: 'devin-usage-not-reported', jobs: 4 },
      { usage_missing: 'devin-session-db-missing', jobs: 1 },
      { usage_missing: 'tokens-line-not-in-log', jobs: 1 },
    ]);
    expect(report.usage_sources).toEqual([
      { usage_source: 'devin-sessions-db', jobs: 10 },
      { usage_source: 'tokens-line', jobs: 6 },
    ]);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('acus=3.25(10)');
    expect(out).toContain('diff_files=8.5(10)');
    expect(out).toContain('diff_lines=145(10)');
    expect(out).toContain('usage coverage:');
    expect(out).toContain('missing=devin-usage-incomplete:6,devin-usage-not-reported:4');
    expect(out).toContain('sources=devin-sessions-db:10,tokens-line:6');
  });

  it('folds claim lane-hint blocking codes into group evidence with reason tallies', async () => {
    // Each overridden job claims off its hint before its merge verdict; the
    // market's recorded blocked-by codes tally per known-cohort outcome.
    // The recorded empty list is the "nothing blocked it" verdict and stays
    // out of the count, like every other unrecorded signal.
    const claim = (job: string, lane: string, hint: string, reason: string, blocked?: string[]): object =>
      ({ job, event: 'claim', lane, lane_hint: hint, lane_override: reason, ...(blocked === undefined ? {} : { lane_hint_blocked_by: blocked }) });
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-blk-${i}`);
    writeLedger([
      ...jobs.flatMap((job, i) => [
        ...(i < 8 ? [claim(job, 'alpha', 'codex-personal', 'preferred_lane_fallback',
          i < 5 ? ['quota_exhausted', 'saturated'] : i < 7 ? ['held'] : [])] : []),
        event(job, 'alpha', 'code', 'MERGED'),
      ]),
      // A batch_claim override carries no blocking record — stays out.
      { job: 'synthetic-blk-batch', event: 'batch_claim', batch: 'RQ-BATCH-blk', lane: 'alpha', lane_hint: 'devin', lane_override: 'batch_session' },
      event('synthetic-blk-batch', 'alpha', 'code', 'MERGED'),
      // An unknown-cohort blocked claim stays out of the known group's tally.
      claim('synthetic-blk-unq', 'alpha', 'devin', 'preferred_lane_fallback', ['saturated']),
      event('synthetic-blk-unq', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 21 });
    // 5 quota+saturated + 2 held = 7 non-empty records; the two [] verdicts
    // and the batch_claim's absent field do not count.
    expect(p.evidence.lane_blocked_known).toBe(7);
    expect(p.evidence.lane_blocked_reasons).toEqual([
      { reason: 'quota_exhausted', jobs: 5 },
      { reason: 'saturated', jobs: 5 },
      { reason: 'held', jobs: 2 },
    ]);
    // Advisory context only: the held-merge weight math never reads it.
    expect(p.proposed_weight).toBe(0.6);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('lane_blocked=7(quota_exhausted:5,saturated:5,held:2)');
  });

  it('folds recorded repo labels into group evidence and set tallies', async () => {
    // dispatchd's queue rows carry the ready line's repo cell; the fold
    // keeps the newest bounded value per job. Repo identity tallies like
    // usage provenance — every folded outcome counts at set level, while
    // the per-group evidence covers the known cohort only.
    const repoRow = (job: string, lane: string, workClass: string | null, phase: string | null, repo: string): object =>
      ({ job, lane, model: 'synthetic-model', tier: 'work', ...(workClass === null ? {} : { work_class: workClass }), ...(phase === null ? {} : { phase }), repo });
    writeLedger([
      ...Array.from({ length: 15 }, (_, i) => repoRow(`synthetic-repo-a-${i}`, 'alpha', 'code', 'MERGED', 'phantom')),
      ...Array.from({ length: 5 }, (_, i) => repoRow(`synthetic-repo-b-${i}`, 'alpha', 'code', 'MERGED', 'ashlrai/lexicon')),
      // An unclassified outcome (no recorded class) still tallies its repo.
      { job: 'synthetic-repo-unc', lane: 'alpha', phase: 'MERGED', repo: 'phantom' },
      // An unknown-cohort outcome tallies the same way — repo is not merge evidence.
      repoRow('synthetic-repo-unq', 'alpha', 'code', 'VERIFIED', 'locus'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ known_outcomes: 20, unknown_outcomes: 1, unclassified_outcomes: 1 });
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20 });
    expect(p.evidence.repos_known).toBe(20);
    expect(p.evidence.repos).toEqual([
      { repo: 'phantom', jobs: 15 },
      { repo: 'ashlrai/lexicon', jobs: 5 },
    ]);
    // Set-level repos tally every folded outcome: 15+1 phantom, 5 lexicon, 1 locus.
    expect(report.repos).toEqual([
      { repo: 'phantom', jobs: 16 },
      { repo: 'ashlrai/lexicon', jobs: 5 },
      { repo: 'locus', jobs: 1 },
    ]);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('repos=20(phantom:15,ashlrai/lexicon:5)');
    expect(out).toContain('repo mix: phantom:16,ashlrai/lexicon:5,locus:1');
  });

  it('tallies recorded model and tier labels into group evidence as advisory context', async () => {
    // The group's held-merge rate pools every recorded executor model and
    // queue tier; the tallies name that composition without touching the
    // weight. Jobs without a recorded label stay uncounted — coverage,
    // never a zero-filled cell — and an overlong recorded value is
    // skipped, never truncated into a misleading cell.
    const execRow = (job: string, lane: string, workClass: string, phase: string, model: string | null, tier: string | null): object => ({
      job, lane, work_class: workClass, phase,
      ...(model === null ? {} : { model }),
      ...(tier === null ? {} : { tier }),
    });
    writeLedger([
      ...Array.from({ length: 10 }, (_, i) => execRow(`synthetic-exec-a-${i}`, 'alpha', 'code', 'MERGED', 'model-a', 'work')),
      ...Array.from({ length: 6 }, (_, i) => execRow(`synthetic-exec-b-${i}`, 'alpha', 'code', 'MERGED', 'model-b', 'fast')),
      ...Array.from({ length: 4 }, (_, i) => execRow(`synthetic-exec-c-${i}`, 'alpha', 'code', 'MERGED', 'model-a', 'frontier')),
      // No recorded executor labels: known outcomes that move the group's
      // merge rate but contribute to neither composition tally.
      execRow('synthetic-exec-nomodel', 'alpha', 'code', 'MERGED', null, null),
      execRow('synthetic-exec-notier', 'alpha', 'code', 'MERGED', 'model-c', null),
      // An overlong recorded model is skipped; its in-bound tier still tallies.
      execRow('synthetic-exec-long', 'alpha', 'code', 'MERGED', 'x'.repeat(129), 'work'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 23, proposed_weight: 0.6 });
    expect(p.evidence.models_known).toBe(21);
    expect(p.evidence.models).toEqual([
      { model: 'model-a', jobs: 14 },
      { model: 'model-b', jobs: 6 },
      { model: 'model-c', jobs: 1 },
    ]);
    expect(p.evidence.tiers_known).toBe(21);
    expect(p.evidence.tiers).toEqual([
      { tier: 'work', jobs: 11 },
      { tier: 'fast', jobs: 6 },
      { tier: 'frontier', jobs: 4 },
    ]);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('models=21(model-a:14,model-b:6,model-c:1)');
    expect(out).toContain('tiers=21(work:11,fast:6,frontier:4)');
  });

  it('tallies recorded sublane labels into group evidence as advisory context', async () => {
    // dispatchd stamps `sublane` on every row of a broker-share job — the
    // claude pool's SUBLANE claude:fable planning/orchestration share —
    // and a broker-share row's model field carries the lane's configured
    // launch label rather than the model that ran, so the sublane word is
    // the only recorded marker of which share produced the group's
    // merges. The tally is advisory context like the model/tier
    // composition: it never touches the weight, and jobs without a
    // recorded label stay uncounted — coverage, never a zero-filled cell.
    const subRow = (job: string, lane: string, workClass: string, phase: string, sublane: string | null): object => ({
      job, lane, work_class: workClass, phase,
      ...(sublane === null ? {} : { sublane }),
    });
    writeLedger([
      ...Array.from({ length: 10 }, (_, i) => subRow(`synthetic-sub-a-${i}`, 'claude', 'code', 'MERGED', 'fable')),
      ...Array.from({ length: 6 }, (_, i) => subRow(`synthetic-sub-b-${i}`, 'claude', 'code', 'MERGED', 'fable')),
      // Catalog-model work carries no sublane label: known outcomes that
      // move the group's merge rate but contribute to no sublane cell.
      ...Array.from({ length: 4 }, (_, i) => subRow(`synthetic-sub-c-${i}`, 'claude', 'code', 'MERGED', null)),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'claude', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence.sublanes_known).toBe(16);
    expect(p.evidence.sublanes).toEqual([{ sublane: 'fable', jobs: 16 }]);
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('sublanes=16(fable:16)');
  });

  it('keeps executor tallies null when no outcome recorded a model or tier', async () => {
    writeLedger(Array.from({ length: 20 }, (_, i) => ({
      job: `synthetic-exec-none-${i}`, lane: 'alpha', work_class: 'code', phase: 'MERGED',
    })));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0].evidence).toMatchObject({
      models_known: 0, models: null, tiers_known: 0, tiers: null,
      sublanes_known: 0, sublanes: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('models=');
    expect(out).not.toContain('tiers=');
    expect(out).not.toContain('sublanes=');
  });

  it('reports null usage tallies when the ledger was not read', async () => {
    const { code, report } = await runJson();
    expect(code).toBe(1);
    expect(report).toMatchObject({ usage_missing: null, usage_sources: null, repos: null });
  });
});

describe('unknown-outcome resolution', () => {
  // Finish rows carry empty/exit_code plus a failure classification
  // (failure_class, else failure_reason, else pool_error); the fold keeps
  // them on the outcome and the report resolves the merged:null cohort.
  const finishRow = (job: string, extra: Record<string, unknown>): object =>
    ({ job, lane: 'alpha', work_class: 'code', event: 'finish', ...extra });

  it('counts empty finishes, nonzero exits and failure classes inside the unknown cohort', async () => {
    writeLedger([
      ...merged(20),
      // Three crashed-empty runs: every signal overlaps on the same jobs.
      ...[0, 1, 2].map(i => finishRow(`synthetic-unq-crash-${i}`, { empty: true, exit_code: 1, failure_class: 'quota' })),
      // Two nonzero exits without an empty verdict or class.
      ...[0, 1].map(i => finishRow(`synthetic-unq-exit-${i}`, { exit_code: 2 })),
      // One classified failure without a usable exit code.
      finishRow('synthetic-unq-class', { failure_class: 'authentication' }),
      // Four jobs with no finish signal at all — in flight or awaiting a verdict.
      ...[0, 1, 2, 3].map(i => event(`synthetic-unq-open-${i}`, 'alpha', 'code', 'VERIFIED')),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 10, unclassified_outcomes: 0,
      unknown_empty: 3, unknown_nonzero_exit: 5, unknown_unresolved: 4,
      unknown_failure_classes: [
        { failure_class: 'quota', jobs: 3 },
        { failure_class: 'authentication', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('unknown resolution: empty=3 diff=0 nonzero_exit=5 skipped=0 deferred=0 noop=0 handoffs=0 provider_walls=0 node_outcomes=0 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=4');
    expect(out).toContain('failure_classes=quota:3,authentication:1');
  });

  it('counts recorded nonzero diffs inside the unknown cohort without resolving them', async () => {
    // The positive side of the same finish verdict `unknown_empty`
    // counts: `empty: false` is the measured nonzero-diff answer, and a
    // positive recorded diff_files/diff_lines is the same measurement's
    // size evidence where the boolean stayed unrecorded (the fields
    // join independently newest-explicit-wins). A job carrying one
    // produced publishable work — its missing merge verdict is awaiting
    // the publish/merge pipeline's recorded answer, so it stays in
    // unknown_unresolved however the tally reads. A recorded zero size,
    // the empty:true verdict and an unmeasured job never count.
    writeLedger([
      ...merged(20),
      // A known-cohort job's diff evidence never joins the unknown tally.
      event('synthetic-known-diff', 'alpha', 'code', 'MERGED', { empty: false, exit_code: 0 }),
      // The measured nonzero-diff verdict itself.
      finishRow('synthetic-unq-diff-flag', { empty: false, exit_code: 0 }),
      // The size fields where the boolean stayed unrecorded.
      finishRow('synthetic-unq-diff-files', { diff_files: 4, exit_code: 0 }),
      finishRow('synthetic-unq-diff-lines', { diff_lines: 120, exit_code: 0 }),
      // A later finish row's explicit empty:false supersedes an earlier
      // empty:true on the same job — the standing verdict counts once.
      finishRow('synthetic-unq-diff-flip', { empty: true, exit_code: 0 }),
      finishRow('synthetic-unq-diff-flip', { empty: false, exit_code: 0 }),
      // Recorded evidence that is not a diff: a zero size with no
      // boolean, and the negative verdict itself.
      finishRow('synthetic-unq-diff-zero', { diff_files: 0, diff_lines: 0, exit_code: 0 }),
      finishRow('synthetic-unq-empty', { empty: true, exit_code: 0 }),
      // A job with no finish signal stays untallied.
      event('synthetic-unq-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 21, unknown_outcomes: 7,
      unknown_empty: 1, unknown_nonzero_exit: 0, unknown_diff: 4,
      // The empty finish is explained by its own verdict; every other
      // job produced work or recorded nothing — all six stay unresolved.
      unknown_unresolved: 6,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('empty=1 diff=4 nonzero_exit=0');
  });

  it('keeps the diff tally real whenever the jobs read succeeded and null when it did not', async () => {
    // The diff verdict is jobs-ledger evidence like empty and
    // nonzero_exit — no side-ledger join — so a readable ledger with no
    // diff rows reports a real zero, while an unreadable one reports
    // null, never an empty measurement claiming no diffs were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_diff: 0, unknown_unresolved: 0,
    });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_diff: null, unknown_unresolved: null,
    });
  });

  it('tallies failure_reason and pool_error labels the same way as failure_class', async () => {
    // dispatchd writes failure_class only for the devin pool; other lanes
    // record failure_reason or pool_error on the same finish rows.
    writeLedger([
      ...merged(20),
      finishRow('synthetic-unq-timeout', { empty: true, exit_code: 124, failure_reason: 'launch_timeout' }),
      finishRow('synthetic-unq-rate', { exit_code: 1, pool_error: 'rate_limit' }),
      finishRow('synthetic-unq-quota', { exit_code: 1, pool_error: 'usage_limit', failure_reason: 'provider_usage_limit' }),
      finishRow('synthetic-unq-clean', { empty: false, exit_code: 0 }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4,
      unknown_empty: 1, unknown_nonzero_exit: 3, unknown_unresolved: 1,
      unknown_failure_classes: [
        { failure_class: 'launch_timeout', jobs: 1 },
        { failure_class: 'provider_usage_limit', jobs: 1 },
        { failure_class: 'rate_limit', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('failure_classes=launch_timeout:1,provider_usage_limit:1,rate_limit:1');
  });

  it('tallies the recorded empty_class verdicts inside the unknown cohort', async () => {
    // dispatchd's classify_empty triage splits the empty share: no_diff is a
    // healthy no-op, error the infrastructure share, unknown a capture gap.
    writeLedger([
      ...merged(20),
      finishRow('synthetic-unq-nd-1', { empty: true, exit_code: 0, empty_class: 'no_diff' }),
      finishRow('synthetic-unq-nd-2', { empty: true, exit_code: 0, empty_class: 'no_diff' }),
      finishRow('synthetic-unq-err-1', { empty: true, exit_code: 1, empty_class: 'error', failure_class: 'quota' }),
      finishRow('synthetic-unq-unk-1', { empty: true, empty_class: 'unknown' }),
      // Out-of-vocabulary spellings never mint a class tally.
      finishRow('synthetic-unq-bad', { empty: true, exit_code: 1, empty_class: 'infra' }),
      // A verified row with no finish signal stays unresolved and untallied.
      event('synthetic-unq-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 6,
      unknown_empty: 5, unknown_nonzero_exit: 2, unknown_unresolved: 1,
      unknown_empty_classes: [
        { empty_class: 'no_diff', jobs: 2 },
        { empty_class: 'error', jobs: 1 },
        { empty_class: 'unknown', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('empty_classes=no_diff:2,error:1,unknown:1');
  });

  it('tallies the fleet\'s recorded empty tags inside the unknown cohort', async () => {
    // `phm jobs empty --record` appends job.empty-tag.v1 rows to
    // metrics/empty-tags.jsonl — the fleet's own why-it-ended-empty
    // classification. The tally explains the merged:null cohort's empty
    // finishes without touching the unresolved remainder or weight math.
    const tagRow = (job: string, tag: string): object =>
      ({ schema: 'job.empty-tag.v1', job, lane: 'alpha', tag });
    writeLedger([
      ...merged(20),
      finishRow('synthetic-unq-ad-1', { empty: true, exit_code: 0 }),
      finishRow('synthetic-unq-ad-2', { empty: true, exit_code: 0 }),
      finishRow('synthetic-unq-pc-1', { empty: true, exit_code: 1, failure_class: 'quota' }),
      finishRow('synthetic-unq-unk-1', { empty: true, empty_class: 'unknown' }),
      event('synthetic-unq-open', 'alpha', 'code', 'VERIFIED'),
      // A known-cohort job's tag never joins the unknown tally.
      event('synthetic-known-tag', 'alpha', 'code', 'MERGED'),
    ]);
    writeEmptyTags([
      tagRow('synthetic-unq-ad-1', 'already_done'),
      tagRow('synthetic-unq-ad-2', 'already_done'),
      tagRow('synthetic-unq-pc-1', 'pool_cap'),
      tagRow('synthetic-unq-unk-1', 'unknown'),
      tagRow('synthetic-unq-open', 'blocked'),
      tagRow('synthetic-known-tag', 'blocked'),
      tagRow('synthetic-no-outcome', 'blocked'),
      // Out-of-vocabulary and wrong-schema rows never mint a tally.
      tagRow('synthetic-unq-ad-1', 'sideways'),
      { schema: 'jobs.empty-tags.v1', job: 'synthetic-unq-ad-2', lane: 'alpha', tag: 'blocked' },
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 21, unknown_outcomes: 5,
      empty_tag_state: 'read', empty_tag_truncated: false,
      // The tag explains composition; the unresolved remainder is unchanged.
      unknown_unresolved: 1,
      unknown_empty_tags: [
        { tag: 'already_done', jobs: 2 },
        { tag: 'blocked', jobs: 1 },
        { tag: 'pool_cap', jobs: 1 },
        { tag: 'unknown', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('empty_tags=read');
    expect(out).toContain('empty_tags=already_done:2,blocked:1,pool_cap:1,unknown:1');
  });

  it('reports unknown_empty_tags null when the tags ledger was not read', async () => {
    // No empty-tags.jsonl: tag coverage is unknown, so the tally is null —
    // never an empty list claiming no empty jobs were tagged.
    writeLedger([...merged(20), finishRow('synthetic-unq-ad-1', { empty: true, exit_code: 0 })]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', empty_tag_state: 'missing', empty_tag_truncated: false,
      unknown_empty_tags: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('empty_tags=missing');
    expect(out).toContain('empty-tag coverage: empty-tags.jsonl missing');
    expect(out).not.toContain('empty_tags=already_done');
  });

  it('never counts finish signals from the known cohort as unknown resolution', async () => {
    writeLedger([
      // A merged job can still carry a nonzero exit (the PR landed anyway)
      // and an empty verdict on an earlier attempt — neither is unknown.
      ...Array.from({ length: 20 }, (_, i) => event(`synthetic-known-${i}`, 'alpha', 'code', 'MERGED',
        i === 0 ? { empty: true, exit_code: 1, failure_class: 'quota' } : { empty: false, exit_code: 0 })),
      event('synthetic-unq-clean', 'alpha', 'code', 'VERIFIED', { empty: false, exit_code: 0 }),
    ]);
    const { report } = await runJson();
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 1,
      unknown_empty: 0, unknown_nonzero_exit: 0, unknown_unresolved: 1,
      unknown_failure_classes: [],
    });
  });

  it('reports null resolution counts when the ledger was not read', async () => {
    const { code, report } = await runJson();
    expect(code).toBe(1);
    expect(report).toMatchObject({
      status: 'unavailable',
      unknown_empty: null, unknown_nonzero_exit: null, unknown_diff: null, unknown_failure_classes: null,
      unknown_empty_classes: null, unknown_task_outcomes: null,
      unknown_skipped: null, unknown_skip_reasons: null, unknown_empty_tags: null,
      unknown_deferred: null, unknown_defer_reasons: null,
      unknown_noop: null, unknown_noop_reasons: null,
      unknown_unresolved: null,
    });
  });

  it('tallies batch-member task_outcome words and exempts the requeue words from unresolved', async () => {
    // dispatchd's batcher closes members with task_outcome rows — the
    // member's only finish boundary, since batch members get no per-member
    // finish row. The RETRY words (failed/deferred/unreported) are the
    // recorded failure signal; done/skipped members still await their own
    // publish verdict, and RQ-BATCH-* session rows never mint outcomes.
    const requeued = [
      ...[0, 1, 2].map(i => `synthetic-batch-fail-${i}`),
      ...[0, 1].map(i => `synthetic-batch-defer-${i}`),
      'synthetic-batch-unrep',
    ];
    const awaiting = [
      ...[0, 1].map(i => `synthetic-batch-done-${i}`),
      'synthetic-batch-skip',
      'synthetic-batch-open',
    ];
    const members = [...requeued, ...awaiting];
    const word = (job: string, outcome: string): object =>
      ({ job, event: 'task_outcome', batch: 'RQ-BATCH-syn0001', lane: 'alpha', outcome });
    writeLedger([
      ...merged(20),
      { job: 'RQ-BATCH-syn0001', event: 'launch', lane: 'alpha' },
      { job: 'RQ-BATCH-syn0001', event: 'finish', lane: 'alpha', wall_s: 800, tokens_total: 40000 },
      ...members.map(job => ({ job, event: 'batch_claim', batch: 'RQ-BATCH-syn0001', lane: 'alpha', tier: 'work' })),
      ...[0, 1, 2].map(i => word(`synthetic-batch-fail-${i}`, 'failed')),
      ...[0, 1].map(i => word(`synthetic-batch-defer-${i}`, 'deferred')),
      word('synthetic-batch-unrep', 'unreported'),
      ...[0, 1].map(i => word(`synthetic-batch-done-${i}`, 'done')),
      word('synthetic-batch-skip', 'skipped'),
      // A solo in-flight job joins the same awaiting-verdict remainder.
      { job: 'synthetic-solo-open', event: 'claim', lane: 'alpha' },
    ]);
    // Members carry no work_class of their own; the market's route_decision
    // journal is the recorded classification, same as every other job.
    writeMarket([...members, 'synthetic-solo-open']
      .map((job, i) => marketDecision(job, 'code', 2_000 + i)));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 11, unclassified_outcomes: 0,
      unknown_empty: 0, unknown_nonzero_exit: 0,
      unknown_task_outcomes: [
        { task_outcome: 'failed', jobs: 3 },
        { task_outcome: 'deferred', jobs: 2 },
        { task_outcome: 'done', jobs: 2 },
        { task_outcome: 'skipped', jobs: 1 },
        { task_outcome: 'unreported', jobs: 1 },
      ],
      // The six requeued members are explained attempts; done/skipped members,
      // the member still awaiting its word and the solo in-flight job are not.
      unknown_unresolved: 5,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('unresolved=5');
    expect(out).toContain('task_outcomes=failed:3,deferred:2,done:2,skipped:1,unreported:1');
  });

  it('counts standing skip-gate declines inside the unknown cohort and exempts them from unresolved', async () => {
    // dispatchd's skip gate and precheck write skipped_empty/precheck_skip
    // receipts when they decline a launch; a later claim supersedes the
    // decline, a dry-run receipt (applied:false) never mints one, and the
    // detailed dupcheck receipt never joins — its paired skipped_empty row
    // carries the canonical decline.
    const skipRow = (job: string, extra: Record<string, unknown>): object =>
      ({ job, lane: 'alpha', work_class: 'code', event: 'skipped_empty', ...extra });
    writeLedger([
      ...merged(20),
      // Three standing declines: two share the empty-gate reason label,
      // one carries only the gate's integer code.
      skipRow('synthetic-skip-reason-1', { reason: 'prompt_empty_same_base_24h' }),
      skipRow('synthetic-skip-reason-2', { reason: 'prompt_empty_same_base_24h' }),
      skipRow('synthetic-skip-code', { code: 13 }),
      // Declined then dispatched: the claim supersedes, leaving an ordinary
      // in-flight job in the remainder.
      skipRow('synthetic-skip-dispatched', { reason: 'task_empty_repeat_24h' }),
      { job: 'synthetic-skip-dispatched', event: 'claim', lane: 'alpha', work_class: 'code' },
      // A lone dry-run receipt records the job still launched — it mints
      // no decline and stays an ordinary unresolved row.
      skipRow('synthetic-skip-dryrun', { reason: 'prompt_empty_same_base_24h', applied: false }),
      // The detailed dupcheck receipt never joins on its own.
      { job: 'synthetic-skip-dupcheck', event: 'dupcheck_skip', lane: 'alpha', work_class: 'code', reason: 'already_on_master' },
      // A plain in-flight job joins the same remainder.
      event('synthetic-skip-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 7, unclassified_outcomes: 0,
      unknown_skipped: 3,
      unknown_skip_reasons: [
        { reason: 'prompt_empty_same_base_24h', jobs: 2 },
        { reason: 'code:13', jobs: 1 },
      ],
      // The superseded, dry-run, dupcheck-only and open jobs carry no
      // recorded failure signal and stay unresolved.
      unknown_unresolved: 4,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('skipped=3 deferred=0 noop=0 handoffs=0 provider_walls=0 node_outcomes=0 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=4');
    expect(out).toContain('skip_reasons=prompt_empty_same_base_24h:2,code:13:1');
  });

  it('classifies dead launches by their give_up reason and leaves transient receipts unresolved', async () => {
    // dispatchd drops a job whose launch budget is spent or whose failure is
    // permanent: the launch_failed give_up receipt is the only recorded
    // cause for a job that never reached finish. Retry receipts are
    // transient backoff and launch_terminal rows fire on requeues and
    // skips, so neither resolves the missing verdict.
    const launchRow = (job: string, extra: Record<string, unknown>): object =>
      ({ job, lane: 'alpha', work_class: 'code', event: 'launch_failed', ...extra });
    writeLedger([
      ...merged(20),
      launchRow('synthetic-dead-quota', { reason: 'provider_unavailable', class: 'permanent', action: 'give_up', attempt: 1 }),
      launchRow('synthetic-dead-auth', { reason: 'authentication', class: 'permanent', action: 'give_up', attempt: 1 }),
      launchRow('synthetic-dead-timeout', { reason: 'launch_timeout', action: 'give_up', attempt: 3 }),
      // Transient receipts, terminal markers and verified in-flight rows
      // carry no dead-launch cause and stay unresolved.
      launchRow('synthetic-retry', { reason: 'provider_unavailable', action: 'retry', attempt: 1 }),
      { job: 'synthetic-terminal', event: 'launch_terminal', reason: 'launcher-exited', lane: 'alpha', work_class: 'code' },
      event('synthetic-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 6, unclassified_outcomes: 0,
      unknown_failure_classes: [
        { failure_class: 'authentication', jobs: 1 },
        { failure_class: 'launch_timeout', jobs: 1 },
        { failure_class: 'provider_unavailable', jobs: 1 },
      ],
      // Every recognized launch_failed receipt tallies diagnostically —
      // give_up and transient retry alike — while only the give_up
      // reasons explain through failure_class.
      unknown_launch_failures: 4,
      unknown_launch_fail_reasons: [
        { reason: 'provider_unavailable', jobs: 2 },
        { reason: 'authentication', jobs: 1 },
        { reason: 'launch_timeout', jobs: 1 },
      ],
      unknown_launch_fail_classes: [{ class: 'permanent', jobs: 2 }],
      unknown_launch_fail_actions: [
        { action: 'give_up', jobs: 3 },
        { action: 'retry', jobs: 1 },
      ],
      unknown_unresolved: 3,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('unresolved=3');
    expect(out).toContain('launch_failures=4');
    expect(out).toContain('launch_fail_reasons=provider_unavailable:2,authentication:1,launch_timeout:1');
    expect(out).toContain('launch_fail_classes=permanent:2');
    expect(out).toContain('launch_fail_actions=give_up:3,retry:1');
    expect(out).toContain('failure_classes=authentication:1,launch_timeout:1,provider_unavailable:1');
  });

  it('counts standing keep-queued verdicts inside the unknown cohort and exempts them from unresolved', async () => {
    // dispatchd's launch loop writes dispatch_deferred (duplicate-request),
    // recut_admission defer/ready/skip and precheck_parked receipts when it
    // keeps a ready job queued; a later dispatch, decline or resolved recut
    // verdict supersedes the deferral.
    const deferRow = (job: string, extra: Record<string, unknown>): object =>
      ({ job, lane: 'alpha', work_class: 'code', event: 'dispatch_deferred', ...extra });
    writeLedger([
      ...merged(20),
      // Three standing deferrals across the three receipt families.
      deferRow('synthetic-def-dup-1', { reason: 'duplicate-request', repeatOf: 'RQ-OWNER-1' }),
      deferRow('synthetic-def-dup-2', { reason: 'duplicate-request', repeatOf: 'RQ-OWNER-2' }),
      { job: 'synthetic-def-recut', event: 'recut_admission', lane: 'alpha', work_class: 'code',
        reason: 'recut-in-flight', action: 'defer', repeatOf: 'RQ-RECUT-7' },
      { job: 'synthetic-def-park', event: 'precheck_parked', lane: 'alpha', work_class: 'code',
        code: 13, reason: 'files_and_tests_exist', retry_at: 1762000000, attempt: 1 },
      // Deferred then dispatched: the claim supersedes, leaving an ordinary
      // in-flight job in the remainder.
      deferRow('synthetic-def-dispatched', { reason: 'duplicate-request', repeatOf: 'RQ-OWNER-9' }),
      { job: 'synthetic-def-dispatched', event: 'claim', lane: 'alpha', work_class: 'code' },
      // Deferred then declined: the skip gate's newer decision supersedes.
      { job: 'synthetic-def-declined', event: 'precheck_parked', lane: 'alpha', work_class: 'code',
        code: 13, reason: 'symbols_defined' },
      { job: 'synthetic-def-declined', event: 'skipped_empty', lane: 'alpha', work_class: 'code',
        reason: 'prompt_empty_same_base_24h' },
      // A recut 'ready' verdict resolves the blocker without a dispatch.
      { job: 'synthetic-def-ready', event: 'recut_admission', lane: 'alpha', work_class: 'code',
        reason: 'recut-in-flight', action: 'defer', repeatOf: 'RQ-RECUT-8' },
      { job: 'synthetic-def-ready', event: 'recut_admission', lane: 'alpha', work_class: 'code',
        reason: 'recut-no-current-coverage', action: 'ready' },
      // A plain in-flight job joins the same remainder.
      event('synthetic-def-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 8, unclassified_outcomes: 0,
      unknown_deferred: 4,
      unknown_defer_reasons: [
        { reason: 'duplicate-request', jobs: 2 },
        { reason: 'files_and_tests_exist', jobs: 1 },
        { reason: 'recut-in-flight', jobs: 1 },
      ],
      // The superseded, resolved and open jobs carry no recorded launch
      // decision and stay unresolved; the declined job counts as skipped.
      unknown_skipped: 1,
      unknown_unresolved: 3,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('deferred=4 noop=0 handoffs=0 provider_walls=0 node_outcomes=0 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=3');
    expect(out).toContain('defer_reasons=duplicate-request:2,files_and_tests_exist:1,recut-in-flight:1');
  });

  it('counts standing terminal no-op verdicts inside the unknown cohort and exempts them from unresolved', async () => {
    // dispatchd's admission/recut/repair-freshness verdicts and restock's
    // precheck retirements write {event:'outcome', state:'DONE-NOOP'}
    // rows — the fleet's recorded "no publishable work needed" decision.
    // The verdict explains the missing merge verdict the same way a
    // decline or deferral does; a later launch-decision receipt
    // supersedes it back into the unresolved remainder.
    const noopRow = (job: string, extra: Record<string, unknown> = {}): object =>
      ({ job, lane: 'alpha', work_class: 'code', event: 'outcome', state: 'DONE-NOOP', ...extra });
    writeLedger([
      ...merged(20),
      // Three standing no-op verdicts across the recorded reason labels.
      noopRow('synthetic-noop-merged', { reason: 'already-merged', launched: false }),
      noopRow('synthetic-noop-target-1', { reason: 'target_pr_merged' }),
      noopRow('synthetic-noop-target-2', { reason: 'target_pr_closed' }),
      // A verdict row with no bounded reason tallies as unlabeled; the
      // defensive empty-family spellings mint the same verdict.
      noopRow('synthetic-noop-unlabeled'),
      { job: 'synthetic-noop-empty', lane: 'alpha', work_class: 'code', phase: 'EMPTY', reason: 'target_pr_conflicts_resolved' },
      // Superseded verdicts rejoin the ordinary remainder: a dispatch, a
      // skip-gate decline and a keep-queued receipt are each the fleet's
      // newer recorded decision.
      noopRow('synthetic-noop-dispatched', { reason: 'already-merged' }),
      { job: 'synthetic-noop-dispatched', event: 'claim', lane: 'alpha', work_class: 'code' },
      noopRow('synthetic-noop-declined', { reason: 'already-merged' }),
      { job: 'synthetic-noop-declined', event: 'skipped_empty', lane: 'alpha', work_class: 'code',
        reason: 'prompt_empty_same_base_24h' },
      noopRow('synthetic-noop-deferred', { reason: 'already-merged' }),
      { job: 'synthetic-noop-deferred', event: 'dispatch_deferred', lane: 'alpha', work_class: 'code',
        reason: 'duplicate-request' },
      // A no-op verdict resolving a standing decline/deferral counts once,
      // under noop — the cleared receipts mint no second explanation.
      { job: 'synthetic-noop-resolved', event: 'skipped_empty', lane: 'alpha', work_class: 'code',
        reason: 'prompt_empty_same_base_24h' },
      noopRow('synthetic-noop-resolved', { reason: 'recut-already-merged', repeatOf: 'RQ-PHX-1' }),
      // A task_outcome 'skipped' word resolves to SKIPPED — outside the
      // empty family — and mints no verdict; an ordinary in-flight job
      // joins the same remainder.
      { job: 'synthetic-noop-member', event: 'task_outcome', batch: 'RQ-BATCH-syn9', lane: 'alpha',
        work_class: 'code', outcome: 'skipped' },
      event('synthetic-noop-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 11, unclassified_outcomes: 0,
      unknown_noop: 6,
      unknown_noop_reasons: [
        { reason: 'already-merged', jobs: 1 },
        { reason: 'recut-already-merged', jobs: 1 },
        { reason: 'target_pr_closed', jobs: 1 },
        { reason: 'target_pr_conflicts_resolved', jobs: 1 },
        { reason: 'target_pr_merged', jobs: 1 },
        { reason: 'unlabeled', jobs: 1 },
      ],
      // The superseded verdicts are ordinary unresolved/declined rows;
      // the dispatched job, the skipped member word and the open job are
      // the three genuinely unexplained rows.
      unknown_skipped: 1,
      unknown_deferred: 1,
      unknown_unresolved: 3,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('skipped=1 deferred=1 noop=6 handoffs=0 provider_walls=0 node_outcomes=0 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=3');
    expect(out).toContain('noop_reasons=already-merged:1,recut-already-merged:1,target_pr_closed:1,target_pr_conflicts_resolved:1,target_pr_merged:1,unlabeled:1');
  });

  it('tallies the market\'s recorded route_decision reasons inside the unknown cohort', async () => {
    // work-market.jsonl route_decision rows are the market's per-job routing
    // verdict; the newest row's reason_codes explain why the market was or
    // was not routing each unresolved job — queue-side diagnostic context
    // that never reduces the unresolved remainder or touches weight math.
    const unrouted = (job: string, codes: string[], ts = 3_000): object => ({
      schema: 'work-market.v1', event: 'route_decision', job,
      chosen_lane: null, preferred_lane: 'alpha', work_class: 'code',
      override: null, rejected_lanes: [], reason_codes: codes, ts,
    });
    writeLedger([
      ...merged(20),
      ...[0, 1].map(i => event(`synthetic-mkt-norun-${i}`, 'alpha', 'code', 'VERIFIED')),
      event('synthetic-mkt-admit', 'alpha', 'code', 'VERIFIED'),
      event('synthetic-mkt-hyst', 'alpha', 'code', 'VERIFIED'),
      event('synthetic-mkt-open', 'alpha', 'code', 'VERIFIED'),   // no decision row
    ]);
    writeMarket([
      unrouted('synthetic-mkt-norun-0', ['no_runnable_lane']),
      unrouted('synthetic-mkt-norun-1', ['no_runnable_lane']),
      { ...unrouted('synthetic-mkt-admit', ['no_runnable_lane', 'global_admission']),
        rejected_lanes: [{ lane: 'beta', reason_codes: ['lower_rank'] }] },
      { schema: 'work-market.v1', event: 'route_decision', job: 'synthetic-mkt-hyst',
        chosen_lane: 'alpha', preferred_lane: 'alpha', work_class: 'code', override: null,
        rejected_lanes: [], reason_codes: ['hysteresis_minimum_residency', 'preferred_lane'], ts: 3_000 },
      // A newer decision supersedes the older verdict for the same job —
      // including its per-lane rejection record: 'saturated' on two lanes
      // still counts once for the job.
      { ...unrouted('synthetic-mkt-norun-0', ['saturated'], 4_000),
        rejected_lanes: [
          { lane: 'devin', reason_codes: ['quota_exhausted', 'held'] },
          { lane: 'codex-cmp', reason_codes: ['saturated', 'quota_exhausted'] },
          { lane: 'claude' },
        ] },
      // Known-cohort and market-only jobs never join the unknown tally;
      // the known job's rejections land in its group's advisory evidence.
      { schema: 'work-market.v1', event: 'route_decision', job: 'synthetic-MERGED-alpha-code-0',
        chosen_lane: 'alpha', preferred_lane: 'alpha', work_class: 'code', override: null,
        rejected_lanes: [
          { lane: 'devin', reason_codes: ['quota_exhausted'] },
          { lane: 'codex-cmp', reason_codes: ['quota_exhausted', 'saturated'] },
        ],
        reason_codes: ['preferred_lane'], ts: 3_000 },
      unrouted('synthetic-mkt-nooutcome', ['no_runnable_lane']),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 5, unclassified_outcomes: 0,
      market_state: 'read', market_truncated: false,
      unknown_market_reasons: [
        { reason: 'no_runnable_lane', jobs: 2 },
        { reason: 'global_admission', jobs: 1 },
        { reason: 'hysteresis_minimum_residency', jobs: 1 },
        { reason: 'preferred_lane', jobs: 1 },
        { reason: 'saturated', jobs: 1 },
      ],
      // Two unknown jobs recorded rejections; each contributes each code
      // once however many lanes carried it — the null-reasons lane adds
      // nothing and the recorded-empty lists stay out entirely.
      unknown_market_rejected: 2,
      unknown_market_rejected_reasons: [
        { reason: 'held', jobs: 1 },
        { reason: 'lower_rank', jobs: 1 },
        { reason: 'quota_exhausted', jobs: 1 },
        { reason: 'saturated', jobs: 1 },
      ],
      // The same newest decision's lane-level intent joins too: only
      // synthetic-mkt-hyst's decision named a chosen lane (alpha — the
      // lane it ran on, so agree); every decided job declared the alpha
      // hint and none recorded an override verdict.
      unknown_market_lanes: [{ lane: 'alpha', jobs: 1 }],
      unknown_market_lane_agree: 1,
      unknown_market_lane_diverge: 0,
      unknown_market_preferred: [{ lane: 'alpha', jobs: 4 }],
      unknown_market_overrides: 0,
      unknown_market_override_reasons: [],
      // Market verdicts are diagnostic: every unresolved job stays
      // unresolved however the market routed it.
      unknown_unresolved: 5,
    });
    // The known cohort's group evidence tallies the same record: one job
    // rejected by two lanes still counts each code once.
    expect(report.proposals[0].evidence).toMatchObject({
      market_rejected_known: 1,
      market_rejected_reasons: [
        { reason: 'quota_exhausted', jobs: 1 },
        { reason: 'saturated', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market_reasons=no_runnable_lane:2');
    expect(out).toContain('market_rejected=2(held:1,lower_rank:1,quota_exhausted:1,saturated:1)');
    expect(out).toContain('market_rejected=1(quota_exhausted:1,saturated:1)');
    expect(out).toContain('market_lane=1(agree:1,diverge:0,lanes:alpha:1)');
    expect(out).toContain('market_preferred=alpha:4');
    expect(out).not.toContain('market_overrides=');
    expect(out).toContain('unresolved=5');
  });

  it('reports unknown_market_reasons null when the market ledger was not read', async () => {
    // No work-market.jsonl: decision coverage is unknown, so the tally is
    // null — never an empty list claiming no market reasons were recorded.
    writeLedger([...merged(20), event('synthetic-mkt-open', 'alpha', 'code', 'VERIFIED')]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', market_state: 'missing', market_truncated: false,
      unknown_market_reasons: null,
      // No readable market ledger: rejection coverage is unknown too —
      // null, never an empty tally claiming nothing was rejected.
      unknown_market_rejected: null,
      unknown_market_rejected_reasons: null,
      // The decision's lane-level intent is market-ledger evidence the
      // same way: every lane-intent tally stays null, never an empty
      // list or zero claiming the market recorded none.
      unknown_market_lanes: null,
      unknown_market_lane_agree: null,
      unknown_market_lane_diverge: null,
      unknown_market_preferred: null,
      unknown_market_overrides: null,
      unknown_market_override_reasons: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('market_reasons=');
    expect(out).not.toContain('market_rejected=');
    expect(out).not.toContain('market_lane=');
    expect(out).not.toContain('market_preferred=');
    expect(out).not.toContain('market_overrides=');
  });

  it('tallies the market\'s chosen lane against the lane each known job actually ran', async () => {
    // market_lane is decision-side intent; the group's lane is the launch
    // record — a hysteresis release, batch move or lane change can
    // legitimately diverge. The per-group evidence splits recorded
    // decisions into agree/diverge/none so a lane whose merges rest on
    // off-decision arrivals shows it: advisory context, never the weight.
    const decision = (job: string, chosen: string | null, codes: string[], ts: number): object => ({
      schema: 'work-market.v1', event: 'route_decision', job,
      chosen_lane: chosen, preferred_lane: chosen, work_class: 'code',
      override: null, rejected_lanes: [], reason_codes: codes, ts,
    });
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-ml-${i}`);
    writeLedger(jobs.map((job) => event(job, 'alpha', 'code', 'MERGED')));
    writeMarket([
      // 8 ran where the market sent them; 4 the market sent to beta but
      // ran on alpha; 4 decisions chose no lane yet the jobs still ran;
      // jobs 16-19 carry no decision row at all.
      ...jobs.slice(0, 8).map((job, i) => decision(job, 'alpha', ['preferred_lane'], 3_000 + i)),
      ...jobs.slice(8, 12).map((job, i) => decision(job, 'beta', ['preferred_lane'], 3_000 + i)),
      ...jobs.slice(12, 16).map((job, i) => decision(job, null, ['no_runnable_lane'], 3_000 + i)),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(report.proposals[0].evidence).toMatchObject({
      market_decisions_known: 16,
      market_lane_known: 12,
      market_lane_agree: 8,
      market_lane_diverge: 4,
      market_lane_none: 4,
      market_lanes: [
        { lane: 'alpha', jobs: 8 },
        { lane: 'beta', jobs: 4 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market_lane=16(chosen:12,agree:8,diverge:4,none:4,lanes:alpha:8,beta:4)');
  });

  it('tallies the market\'s preferred lanes, override verdicts and reason codes per known group', async () => {
    // The chosen-lane agree/diverge split names where the market sent
    // work versus where it ran; the same newest route_decision's
    // preferred_lane, override.reason and reason_codes are the
    // decision's why behind that split — the hint the job declared,
    // the market's own reason for picking off-preference and the
    // codes the decision resolved on. Per-group evidence carries all
    // three beside market_lane, advisory context like every other
    // signal, never the weight.
    const decision = (job: string, chosen: string | null, preferred: string | null,
      overrideReason: string | null, codes: string[], ts: number): object => ({
      schema: 'work-market.v1', event: 'route_decision', job,
      chosen_lane: chosen, preferred_lane: preferred, work_class: 'code',
      override: overrideReason === null ? null : { reason: overrideReason },
      rejected_lanes: [], reason_codes: codes, ts,
    });
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-md-${i}`);
    writeLedger(jobs.map((job) => event(job, 'alpha', 'code', 'MERGED')));
    writeMarket([
      // 8 confirmed the alpha hint and ran where the market sent them.
      ...jobs.slice(0, 8).map((job, i) => decision(job, 'alpha', 'alpha', null, ['preferred_lane'], 3_000 + i)),
      // 4 declared alpha but the market picked beta (fallback override);
      // they ran on alpha anyway — diverge from the market's pick.
      ...jobs.slice(8, 12).map((job, i) => decision(job, 'beta', 'alpha', 'preferred_lane_fallback', ['preferred_lane', 'healthy_capacity'], 3_000 + i)),
      // 4 declared gamma, the market recorded no runnable lane and an
      // unknown-preference override, yet the jobs still ran on alpha.
      ...jobs.slice(12, 16).map((job, i) => decision(job, null, 'gamma', 'unknown_preference', ['no_runnable_lane'], 3_000 + i)),
      // jobs 16-19 carry no decision row at all.
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    expect(report.proposals[0].evidence).toMatchObject({
      market_decisions_known: 16,
      market_lane_known: 12,
      market_lane_agree: 8,
      market_lane_diverge: 4,
      market_lane_none: 4,
      // Declared hints: alpha on 12 decisions (8 confirmed + 4 overridden),
      // gamma on the 4 no-runnable-lane ones.
      market_preferred_known: 16,
      market_preferred: [
        { lane: 'alpha', jobs: 12 },
        { lane: 'gamma', jobs: 4 },
      ],
      // Override verdicts: the 4 fallback picks plus the 4
      // unknown-preference no-lane decisions.
      market_overrides_known: 8,
      market_override_reasons: [
        { reason: 'preferred_lane_fallback', jobs: 4 },
        { reason: 'unknown_preference', jobs: 4 },
      ],
      // Reason codes: each job contributes each recorded code once.
      market_reasons_known: 16,
      market_reasons: [
        { reason: 'preferred_lane', jobs: 12 },
        { reason: 'healthy_capacity', jobs: 4 },
        { reason: 'no_runnable_lane', jobs: 4 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market_preferred=16(alpha:12,gamma:4)');
    expect(out).toContain('market_overrides=8(preferred_lane_fallback:4,unknown_preference:4)');
    expect(out).toContain('market_reasons=16(preferred_lane:12,healthy_capacity:4,no_runnable_lane:4)');
  });

  it('tallies the market\'s lane-level routing intent inside the unknown cohort', async () => {
    // chosen_lane/preferred_lane/override.reason on the newest
    // route_decision are the decision's lane-level intent: which lane
    // the market last sent each unexplained job to, which lane the job
    // declared, and the market's own reason for picking off-preference —
    // the decision-side sibling of the claim-side lane_override tallies.
    // Queue-side diagnostic context that never reduces the remainder.
    const decision = (job: string, chosen: string | null, preferred: string | null,
      overrideReason: string | null, ts: number): object => ({
      schema: 'work-market.v1', event: 'route_decision', job,
      chosen_lane: chosen, preferred_lane: preferred, work_class: 'code',
      override: overrideReason === null ? null : { reason: overrideReason },
      rejected_lanes: [], reason_codes: ['preferred_lane'], ts,
    });
    writeLedger([
      ...merged(20),
      event('synthetic-mi-a0', 'alpha', 'code', 'VERIFIED'),
      event('synthetic-mi-a1', 'alpha', 'code', 'VERIFIED'),
      event('synthetic-mi-d0', 'alpha', 'code', 'VERIFIED'),
      event('synthetic-mi-n0', 'beta', 'code', 'VERIFIED'),
      event('synthetic-mi-open', 'alpha', 'code', 'VERIFIED'),   // no decision row
    ]);
    writeMarket([
      decision('synthetic-mi-a0', 'alpha', 'alpha', null, 3_000),
      // A newer decision supersedes: a1's pick moves alpha→beta, so the
      // job that ran on alpha diverges from the market's last intent.
      decision('synthetic-mi-a1', 'alpha', 'alpha', null, 3_000),
      decision('synthetic-mi-a1', 'beta', 'alpha', 'preferred_lane_fallback', 4_000),
      decision('synthetic-mi-d0', 'beta', 'alpha', 'resource_fit', 3_000),
      // A decision that chose no lane still records the declared hint
      // and the market's override verdict — but joins no lane tally.
      decision('synthetic-mi-n0', null, 'gamma', 'unknown_preference', 3_000),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 5, unclassified_outcomes: 0,
      market_state: 'read', market_truncated: false,
      // Chosen lanes: alpha once (a0 ran alpha → agree), beta twice
      // (a1 and d0 both ran alpha → diverge).
      unknown_market_lanes: [
        { lane: 'beta', jobs: 2 },
        { lane: 'alpha', jobs: 1 },
      ],
      unknown_market_lane_agree: 1,
      unknown_market_lane_diverge: 2,
      // Declared hints join whenever recorded, chosen lane or not.
      unknown_market_preferred: [
        { lane: 'alpha', jobs: 3 },
        { lane: 'gamma', jobs: 1 },
      ],
      unknown_market_overrides: 3,
      unknown_market_override_reasons: [
        { reason: 'preferred_lane_fallback', jobs: 1 },
        { reason: 'resource_fit', jobs: 1 },
        { reason: 'unknown_preference', jobs: 1 },
      ],
      // Routing intent is diagnostic: every unresolved job stays
      // unresolved however the market routed it.
      unknown_unresolved: 5,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('market_lane=3(agree:1,diverge:2,lanes:beta:2,alpha:1)');
    expect(out).toContain('market_preferred=alpha:3,gamma:1');
    expect(out).toContain('market_overrides=3(preferred_lane_fallback:1,resource_fit:1,unknown_preference:1)');
    expect(out).toContain('unresolved=5');
  });

  it('tallies joined cross-review verdicts inside the unknown cohort without resolving them', async () => {
    // The review join is queue-side diagnostic context like the market and
    // merge-queue joins: the standing PR's newest recorded cross-model
    // verdict explains what the review gate saw while the merge verdict
    // stayed unrecorded. A `reject` is the recorded reason the PR may never
    // merge — but a review verdict is not a merge verdict, so every joined
    // job stays in the unresolved remainder and weight math is untouched.
    const claim = (job: string, pr: number | null): object =>
      event(job, 'alpha', 'code', 'VERIFIED',
        pr === null ? {} : { pr_url: `https://github.com/ashlrai/phantom/pull/${pr}` });
    writeLedger([
      ...merged(20),
      claim('synthetic-xru-0', 200), claim('synthetic-xru-1', 201),
      claim('synthetic-xru-2', 202), claim('synthetic-xru-3', 203),
      claim('synthetic-xru-4', null),
    ]);
    writeCrossReviews([
      crossReview(200, 'approve'),
      crossReview(201, 'reject'),
      crossReview(202, 'approve'),
      // PR 203 has no recorded review; a decision row is never a verdict.
      { ...crossReview(204, 'approve'), kind: 'decision', action: 'enable-auto-merge' },
      'not json',
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      cross_review_state: 'read', cross_review_truncated: false,
      known_outcomes: 20, unknown_outcomes: 5,
      unknown_cross_reviews: 3,
      unknown_cross_review_verdicts: [
        { verdict: 'approve', jobs: 2 },
        { verdict: 'reject', jobs: 1 },
      ],
      // Review verdicts never resolve the merge question: all five
      // unmerged unknowns stay unresolved however the reviewer ruled.
      unknown_unresolved: 5,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('cross_reviews=3(approve:2,reject:1)');
    expect(out).toContain('unresolved=5');
    expect(out).toContain('cross_review=read');
  });

  it('reports unknown_cross_reviews null when the review ledger was not read', async () => {
    // No cross-review.jsonl: verdict coverage is unknown, so both tallies
    // are null — never an empty list claiming no reviews were recorded.
    writeLedger([
      ...merged(20),
      event('synthetic-xru-open', 'alpha', 'code', 'VERIFIED',
        { pr_url: 'https://github.com/ashlrai/phantom/pull/300' }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', cross_review_state: 'missing', cross_review_truncated: false,
      unknown_cross_reviews: null,
      unknown_cross_review_verdicts: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('cross_reviews=');
    expect(out).toContain('cross-review coverage: cross-review.jsonl missing; no review verdicts joined');
  });

  it('tallies joined review-load observations inside the unknown cohort without resolving them', async () => {
    // The Devin review-gate observation join is review-load context like
    // the cross-review join: the standing PR's newest recorded observation
    // says how much automated review the head attracted while the merge
    // verdict stayed unrecorded. A review observation is not a merge
    // verdict, so every joined job stays in the unresolved remainder and
    // weight math is untouched; a null findings count (the fetch failed)
    // is unknown, never a zero.
    const claim = (job: string, pr: number | null): object =>
      event(job, 'alpha', 'code', 'VERIFIED',
        pr === null ? {} : { pr_url: `https://github.com/ashlrai/phantom/pull/${pr}` });
    writeLedger([
      ...merged(20),
      claim('synthetic-rlu-0', 400), claim('synthetic-rlu-1', 401),
      claim('synthetic-rlu-2', 402), claim('synthetic-rlu-3', 403),
      claim('synthetic-rlu-4', null),
      claim('synthetic-rlu-5', 405),   // claimed PR with no recorded observation
    ]);
    writeReviewSignals([
      reviewSignal(400, { findingsCount: 2, findingsSampled: 2 }),
      reviewSignal(401, { findingsCount: 4, findingsSampled: 4 }),
      reviewSignal(402, { state: 'refused', reason: 'quota-exhausted', findingsCount: null, findingsSampled: 0 }),
      reviewSignal(403, { findingsCount: null, findingsSampled: 0 }),  // fetch failed: findings unknown
      reviewSignal(999),               // no outcome claims PR 999: joins nothing
      'not json',                      // malformed rows never count
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      review_signal_state: 'read', review_signal_truncated: false,
      known_outcomes: 20, unknown_outcomes: 6,
      unknown_review_loads: 4,
      unknown_review_load_states: [
        { state: 'triggered', jobs: 3 },
        { state: 'refused', jobs: 1 },
      ],
      // Findings cover only the two observations that recorded a count:
      // the refused gate and the failed fetch stay out of the mean.
      unknown_review_load_findings_sum: 6,
      unknown_review_load_findings_known: 2,
      // Review observations never resolve the merge question: all six
      // unmerged unknowns stay unresolved however the gate ruled.
      unknown_unresolved: 6,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('review_loads=4(triggered:3,refused:1,findings:3)');
    expect(out).toContain('unresolved=6');
    expect(out).toContain('review_signal=read');
  });

  it('reports unknown_review_loads null when the review-signal ledger was not read', async () => {
    // No review-signals.jsonl: observation coverage is unknown, so all
    // four tallies are null — never an empty list claiming no review-gate
    // activity was recorded.
    writeLedger([
      ...merged(20),
      event('synthetic-rlu-open', 'alpha', 'code', 'VERIFIED',
        { pr_url: 'https://github.com/ashlrai/phantom/pull/500' }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', review_signal_state: 'missing', review_signal_truncated: false,
      unknown_review_loads: null,
      unknown_review_load_states: null,
      unknown_review_load_findings_sum: null,
      unknown_review_load_findings_known: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('review_loads=');
    expect(out).toContain('review-signal coverage: review-signals.jsonl missing; no review-load observations joined');
  });
});

describe('session-handoff advisory evidence', () => {
  /** A session-failover.v1 advisory row in the producer's own shape (contrib/mac/session_handoff.py).
   *  dispatchd appends rate-limit verdicts to jobs.jsonl and quota-exhausted
   *  verdicts to work-market.jsonl; fixtures here exercise the fold's full
   *  closed vocabulary on the jobs ledger. */
  const advisory = (job: string, trigger: string, extra: Record<string, unknown> = {}): object => ({
    schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true,
    job, lane: 'alpha', trigger, target: null, packet: `handffs/${job}.jsonl`,
    next: 'validate-packet-repo-capabilities-and-claim', dispatched: false, ...extra,
  });

  it('tallies handoff advisories per known group as advisory evidence without touching weight math', async () => {
    // Six of twenty merged jobs carry recorded provider-wall advisories:
    // four rate-limit attempt kills and two quota-exhausted pending-lane
    // verdicts. The evidence is diagnostic context — the held-merge
    // weight is computed from merge verdicts alone.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-ho-k-${i}`);
    writeLedger(jobs.flatMap((job, i) => [
      event(job, 'alpha', 'code', 'MERGED'),
      // The advisory's lane is the lane whose run was walled — the same
      // alpha lane the merge verdict names, so the group stays coherent.
      ...(i < 4 ? [advisory(job, 'rate-limit')] : []),
      ...(i >= 4 && i < 6 ? [advisory(job, 'quota-exhausted', { target: 'devin' })] : []),
    ]));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      handoff_known: 6,
      handoff_triggers: [
        { trigger: 'rate-limit', jobs: 4 },
        { trigger: 'quota-exhausted', jobs: 2 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('handoff=6(rate-limit:4,quota-exhausted:2)');
  });

  it('resolves rate-limit unknowns while quota-exhausted stays diagnostic context', async () => {
    // A rate-limit advisory is the fleet's recorded receipt that the run
    // died on a provider usage-limit wall with no usable work — the same
    // kind of failure signal failure_class carries, so it explains the
    // missing merge verdict. quota-exhausted is the pending job's lane
    // measuring zero quota: queue-side context, never a resolution.
    writeLedger([
      ...merged(20),
      ...[0, 1].flatMap(i => [
        event(`synthetic-ho-rate-${i}`, 'alpha', 'code', 'VERIFIED'),
        advisory(`synthetic-ho-rate-${i}`, 'rate-limit', { lane: 'codex-personal' }),
      ]),
      event('synthetic-ho-quota', 'alpha', 'code', 'VERIFIED'),
      advisory('synthetic-ho-quota', 'quota-exhausted', { lane: 'alpha', target: 'devin' }),
      // A plain in-flight job with no advisory stays unresolved.
      event('synthetic-ho-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4, unclassified_outcomes: 0,
      unknown_handoffs: 2,
      unknown_handoff_triggers: [
        { trigger: 'rate-limit', jobs: 2 },
        { trigger: 'quota-exhausted', jobs: 1 },
      ],
      // Only the quota verdict and the open job remain unexplained.
      unknown_unresolved: 2,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('handoffs=2 provider_walls=0 node_outcomes=0 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=2 handoff_triggers=rate-limit:2,quota-exhausted:1');
  });

  it('tallies the advisory lane and reroute target inside the unknown cohort', async () => {
    // The trigger tally names the wall family; the advisory's own
    // lane and target name which lane walled and where the market
    // chose to reroute — the unknown cohort's per-lane wall
    // breakdown. A rate-limit advisory records no target; a
    // quota-exhausted one carries the market's chosen lane.
    writeLedger([
      ...merged(20),
      event('synthetic-ho-lane-rate', 'codex-personal', 'code', 'VERIFIED'),
      advisory('synthetic-ho-lane-rate', 'rate-limit', { lane: 'codex-personal' }),
      event('synthetic-ho-lane-quota-a', 'alpha', 'code', 'VERIFIED'),
      advisory('synthetic-ho-lane-quota-a', 'quota-exhausted', { lane: 'alpha', target: 'devin' }),
      event('synthetic-ho-lane-quota-b', 'alpha', 'code', 'VERIFIED'),
      advisory('synthetic-ho-lane-quota-b', 'quota-exhausted', { lane: 'alpha', target: 'devin' }),
      // A quota verdict whose target stayed unrecorded contributes
      // its lane but no target cell — missing evidence never guesses.
      event('synthetic-ho-lane-quota-c', 'beta', 'code', 'VERIFIED'),
      advisory('synthetic-ho-lane-quota-c', 'quota-exhausted', { lane: 'beta', target: null }),
      event('synthetic-ho-lane-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 5, unclassified_outcomes: 0,
      unknown_handoffs: 1,
      unknown_handoff_triggers: [
        { trigger: 'quota-exhausted', jobs: 3 },
        { trigger: 'rate-limit', jobs: 1 },
      ],
      unknown_handoff_lanes: [
        { lane: 'alpha', jobs: 2 },
        { lane: 'beta', jobs: 1 },
        { lane: 'codex-personal', jobs: 1 },
      ],
      unknown_handoff_targets: [
        { target: 'devin', jobs: 2 },
      ],
      // The rate-limit job explains its verdict; the three quota
      // verdicts and the open job stay unresolved however the
      // market rerouted them.
      unknown_unresolved: 4,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('handoff_lanes=alpha:2,beta:1,codex-personal:1');
    expect(out).toContain('handoff_targets=devin:2');
  });

  it('keeps handoff tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Jobs-ledger rows need no side-ledger join: a readable jobs ledger
    // with no advisories reports zero tallies, while an unreadable one
    // reports null — never an empty list claiming none were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_handoffs: 0, unknown_handoff_triggers: [],
      unknown_handoff_lanes: [], unknown_handoff_targets: [],
      unknown_unresolved: 0,
    });
    expect(report.proposals[0].evidence).toMatchObject({ handoff_known: 0, handoff_triggers: null });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_handoffs: null, unknown_handoff_triggers: null,
      unknown_handoff_lanes: null, unknown_handoff_targets: null,
      unknown_unresolved: null,
    });
  });
});

describe('provider-wall hold evidence', () => {
  /** An autobackoff_hold row in the producer's own shape (contrib/mac/dispatchd.py):
   *  the usage/quota scanner's hold carries pattern/until/src; the auth
   *  scanner's streak hold adds auth_failures. */
  const hold = (job: string, pattern: string, lane = 'alpha', extra: Record<string, unknown> = {}): object => ({
    event: 'autobackoff_hold', lane, job, pattern,
    until: '2026-11-02T00:00:00-05:00', src: 'cli_line', ...extra,
  });

  it('tallies provider-wall holds per known group as advisory evidence without touching weight math', async () => {
    // Six of twenty merged jobs carry recorded provider-wall holds:
    // four usage-limit walls and two auth-failure streaks. The evidence
    // is diagnostic context — the held-merge weight is computed from
    // merge verdicts alone.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-pw-k-${i}`);
    writeLedger(jobs.flatMap((job, i) => [
      event(job, 'alpha', 'code', 'MERGED'),
      ...(i < 4 ? [hold(job, 'codex_usage_limit')] : []),
      ...(i >= 4 && i < 6 ? [hold(job, 'claude_auth_401', 'alpha', { auth_failures: 2, src: 'default' })] : []),
    ]));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      provider_wall_known: 6,
      provider_wall_triggers: [
        { trigger: 'usage-limit', jobs: 4 },
        { trigger: 'auth-failure', jobs: 2 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('provider_wall=6(usage-limit:4,auth-failure:2)');
  });

  it('resolves provider-walled unknowns for both trigger families while unclassified patterns still count', async () => {
    // A hold only lands on a failed or no-work run, so — like a
    // rate-limit handoff — it is the fleet's recorded receipt that the
    // attempt died on a provider wall and explains the missing merge
    // verdict for both families. A pattern outside the producer's
    // mirrored tables still records the hold: the receipt is the
    // verdict, the family label is only its classification.
    writeLedger([
      ...merged(20),
      event('synthetic-pw-usage', 'alpha', 'code', 'VERIFIED'),
      hold('synthetic-pw-usage', 'devin_weekly_quota'),
      event('synthetic-pw-auth', 'alpha', 'code', 'VERIFIED'),
      hold('synthetic-pw-auth', 'claude_auth_401', 'alpha', { auth_failures: 3, src: 'default' }),
      event('synthetic-pw-new', 'alpha', 'code', 'VERIFIED'),
      hold('synthetic-pw-new', 'future_wall_pattern'),
      // A plain in-flight job with no hold stays unresolved.
      event('synthetic-pw-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4, unclassified_outcomes: 0,
      unknown_provider_walls: 3,
      unknown_provider_wall_triggers: [
        { trigger: 'auth-failure', jobs: 1 },
        { trigger: 'usage-limit', jobs: 1 },
      ],
      // Only the open job remains unexplained.
      unknown_unresolved: 1,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('provider_walls=3 node_outcomes=0 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=1');
    expect(out).toContain('provider_wall_triggers=auth-failure:1,usage-limit:1');
  });

  it('tallies the held lane and wall pattern inside the unknown cohort', async () => {
    // The trigger tally names the derived family; the receipt's own
    // pattern id and held lane name which provider wall fired and
    // which lane it held — finer than the family split, and the
    // pattern tallies even when the id sat outside the mirrored
    // trigger tables (its trigger stays null, its signature still
    // recorded).
    writeLedger([
      ...merged(20),
      event('synthetic-pw-lane-usage', 'alpha', 'code', 'VERIFIED'),
      hold('synthetic-pw-lane-usage', 'claude_usage_limit', 'alpha'),
      event('synthetic-pw-lane-auth', 'codex-personal', 'code', 'VERIFIED'),
      hold('synthetic-pw-lane-auth', 'codex_auth_failure', 'codex-personal', { auth_failures: 2, src: 'default' }),
      event('synthetic-pw-lane-new', 'beta', 'code', 'VERIFIED'),
      hold('synthetic-pw-lane-new', 'future_wall_pattern', 'beta'),
      // A plain in-flight job with no hold stays unresolved.
      event('synthetic-pw-lane-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4, unclassified_outcomes: 0,
      unknown_provider_walls: 3,
      unknown_provider_wall_triggers: [
        { trigger: 'auth-failure', jobs: 1 },
        { trigger: 'usage-limit', jobs: 1 },
      ],
      unknown_provider_wall_lanes: [
        { lane: 'alpha', jobs: 1 },
        { lane: 'beta', jobs: 1 },
        { lane: 'codex-personal', jobs: 1 },
      ],
      unknown_provider_wall_patterns: [
        { pattern: 'claude_usage_limit', jobs: 1 },
        { pattern: 'codex_auth_failure', jobs: 1 },
        { pattern: 'future_wall_pattern', jobs: 1 },
      ],
      // Every hold explains its job's missing merge verdict; only
      // the open job remains unexplained.
      unknown_unresolved: 1,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('provider_wall_lanes=alpha:1,beta:1,codex-personal:1');
    expect(out).toContain('provider_wall_patterns=claude_usage_limit:1,codex_auth_failure:1,future_wall_pattern:1');
  });

  it('keeps provider-wall tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Jobs-ledger rows need no side-ledger join: a readable jobs ledger
    // with no holds reports zero tallies, while an unreadable one
    // reports null — never an empty list claiming none were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_provider_walls: 0, unknown_provider_wall_triggers: [],
      unknown_provider_wall_lanes: [], unknown_provider_wall_patterns: [],
      unknown_unresolved: 0,
    });
    expect(report.proposals[0].evidence).toMatchObject({ provider_wall_known: 0, provider_wall_triggers: null });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_provider_walls: null, unknown_provider_wall_triggers: null,
      unknown_provider_wall_lanes: null, unknown_provider_wall_patterns: null,
      unknown_unresolved: null,
    });
  });
});

describe('slot-throttle (pool) evidence', () => {
  /** A pool row in the producer's own shape (contrib/mac/dispatchd.py):
   *  the per-tick ratelimited() scan appends {event:'pool', lane, job,
   *  kind, mem_free_pct, swap_gb} once per (job, class). */
  const pool = (job: string, kind: string, lane = 'alpha', extra: Record<string, unknown> = {}): object => ({
    event: 'pool', lane, job, kind, mem_free_pct: 40, swap_gb: 2, ...extra,
  });

  it('tallies pool detections per known group as advisory evidence without touching weight math', async () => {
    // Six of twenty merged jobs carry recorded slot-throttle detections:
    // four rate-limit hits and two credits-exhausted walls. The evidence
    // is diagnostic context — the held-merge weight is computed from
    // merge verdicts alone.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-pool-k-${i}`);
    writeLedger(jobs.flatMap((job, i) => [
      event(job, 'alpha', 'code', 'MERGED'),
      ...(i < 4 ? [pool(job, 'rate_limit')] : []),
      ...(i >= 4 && i < 6 ? [pool(job, 'credits_exhausted')] : []),
    ]));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      pool_known: 6,
      pool_kinds: [
        { kind: 'rate_limit', jobs: 4 },
        { kind: 'credits_exhausted', jobs: 2 },
      ],
      // Every fixture row carries the producer's default host readings
      // (mem_free_pct 40, swap_gb 2 — headroom, never pressured).
      pool_mem_free_known: 6, pool_mem_free_pct_mean: 40,
      pool_swap_known: 6, pool_swap_gb_mean: 2, pool_pressured: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('pool=6(rate_limit:4,credits_exhausted:2)');
    expect(out).toContain('pool_host=free_pct:40(6),swap_gb:2(6),pressured:0');
  });

  it('folds the pool receipts\' host vitals as per-signal coverage with the pressured count', async () => {
    // mem_free_pct/swap_gb are the scanning tick's host reading at
    // detection time — detection-time environment beside the kind
    // tally, never a verdict. Coverage and means stay per-signal: a
    // row recording only one reading, a null or malformed value drops
    // that signal without touching the other, and the pressured count
    // applies the fleet's MEMORY_GUARD severe legs once per job however
    // many legs breach.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-pool-v-${i}`);
    writeLedger(jobs.flatMap((job, i) => [
      event(job, 'alpha', 'code', 'MERGED'),
      ...(i < 2 ? [pool(job, 'rate_limit')] : []),
      // Both legs breach: free 12 < lowFreePct 25 and swap 60 > backstop 48.
      ...(i === 2 ? [pool(job, 'rate_limit', 'alpha', { mem_free_pct: 12, swap_gb: 60 })] : []),
      // Free leg only: 20 < 25 while swap stays unrecorded.
      ...(i === 3 ? [pool(job, 'usage_limit', 'alpha', { mem_free_pct: 20, swap_gb: null })] : []),
      // Swap leg only: 70 > 48 while free stays unrecorded.
      ...(i === 4 ? [pool(job, 'model_capacity', 'alpha', { mem_free_pct: null, swap_gb: 70 })] : []),
      // No vitals recorded at all — kind still tallies, both denominators skip it.
      ...(i === 5 ? [pool(job, 'rate_limit', 'alpha', { mem_free_pct: null, swap_gb: null })] : []),
    ]));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20 });
    expect(p.evidence).toMatchObject({
      pool_known: 6,
      pool_kinds: [
        { kind: 'rate_limit', jobs: 4 },
        { kind: 'model_capacity', jobs: 1 },
        { kind: 'usage_limit', jobs: 1 },
      ],
      pool_mem_free_known: 4, pool_mem_free_pct_mean: 28, // (40 + 40 + 12 + 20) / 4
      pool_swap_known: 4, pool_swap_gb_mean: 33.5, // (2 + 2 + 60 + 70) / 4
      pool_pressured: 3,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('pool_host=free_pct:28(4),swap_gb:33.5(4),pressured:3');
  });

  it('tallies unknown-cohort throttle detections diagnostically without reducing unresolved', async () => {
    // The receipt is scan-time evidence, not a terminal verdict: a job
    // whose run recovered, is still in flight, or finished without a
    // pool_error all carry it, so it tallies the recorded classes but
    // never explains the missing merge verdict — every one of these
    // jobs stays unresolved like a plain in-flight job.
    writeLedger([
      ...merged(20),
      event('synthetic-pool-a', 'alpha', 'code', 'VERIFIED'),
      pool('synthetic-pool-a', 'rate_limit'),
      event('synthetic-pool-b', 'alpha', 'code', 'VERIFIED'),
      pool('synthetic-pool-b', 'usage_limit'),
      event('synthetic-pool-c', 'alpha', 'code', 'VERIFIED'),
      pool('synthetic-pool-c', 'model_capacity'),
      // A plain in-flight job with no detection stays unresolved too.
      event('synthetic-pool-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4, unclassified_outcomes: 0,
      unknown_pool_throttles: 3,
      unknown_pool_kinds: [
        { kind: 'model_capacity', jobs: 1 },
        { kind: 'rate_limit', jobs: 1 },
        { kind: 'usage_limit', jobs: 1 },
      ],
      // All four unknowns stay unresolved — the detections are
      // diagnostic context, never a terminal verdict.
      unknown_unresolved: 4,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('unresolved=4 pool_throttles=3(model_capacity:1,rate_limit:1,usage_limit:1)');
  });

  it('keeps pool tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Jobs-ledger rows need no side-ledger join: a readable jobs ledger
    // with no detections reports zero tallies, while an unreadable one
    // reports null — never an empty list claiming none were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_pool_throttles: 0, unknown_pool_kinds: [], unknown_unresolved: 0,
    });
    expect(report.proposals[0].evidence).toMatchObject({ pool_known: 0, pool_kinds: null });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_pool_throttles: null, unknown_pool_kinds: null, unknown_unresolved: null,
    });
  });
});

describe('node-runner verdict evidence', () => {
  /** A phm-node-runner.v1 finish row in the producer's own shape
   *  (src/core/drive/nodes/runner.ts): `job` is the per-claim id
   *  (<jobId>:<token>) and `jobId` the logical queue id the fold keys —
   *  the attempt id must never mint an outcome of its own. */
  const nodeRow = (jobId: string, outcome: string, extra: Record<string, unknown> = {}): object => ({
    schema: 'phm-node-runner.v1', event: 'finish',
    job: `${jobId}:tok-1`, jobId, node: 'node-a', pack: 'shell-check',
    outcome, ...extra,
  });

  it('treats the recorded node verdict as the offloaded job\'s terminal execution verdict', async () => {
    // Node-pack jobs produce result artifacts, not pull requests, so
    // merged stays null however the pack ended — but the runner's
    // finish row is the fleet's recorded answer to "did the work run".
    // All three verdict words explain the missing merge verdict: a
    // failed/fenced attempt is the recorded failure signal and a
    // succeeded attempt is the terminal success the node path exists
    // to produce, so every one leaves unknown_unresolved.
    writeLedger([
      ...merged(20),
      event('synthetic-node-ok', 'alpha', 'code', 'VERIFIED'),
      nodeRow('synthetic-node-ok', 'succeeded'),
      event('synthetic-node-err', 'alpha', 'code', 'VERIFIED'),
      nodeRow('synthetic-node-err', 'failed'),
      event('synthetic-node-fence', 'alpha', 'code', 'VERIFIED'),
      nodeRow('synthetic-node-fence', 'fenced'),
      // A plain in-flight job with no verdict stays unresolved.
      event('synthetic-node-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4, unclassified_outcomes: 0,
      unknown_node_outcomes: 3,
      unknown_node_verdicts: [
        { verdict: 'failed', jobs: 1 },
        { verdict: 'fenced', jobs: 1 },
        { verdict: 'succeeded', jobs: 1 },
      ],
      unknown_unresolved: 1,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('node_outcomes=3 session_pool_completed=0 publish_verdicts=0 launch_failures=0 unresolved=1');
    expect(out).toContain('node_verdicts=failed:1,fenced:1,succeeded:1');
  });

  it('tallies node verdicts per known group as advisory evidence without touching weight math', async () => {
    // A merged job can still carry a node verdict — the job was
    // attempted on the node pool, then reached its merge verdict
    // through another path. The evidence shows how much of the
    // group's held-merge cohort survived node execution; the weight
    // math still moves on held-merge rate alone.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-node-k-${i}`);
    writeLedger(jobs.flatMap((job, i) => [
      event(job, 'alpha', 'code', 'MERGED'),
      ...(i < 2 ? [nodeRow(job, 'failed')] : []),
      ...(i === 2 ? [nodeRow(job, 'succeeded')] : []),
    ]));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      node_outcomes_known: 3,
      node_verdicts: [
        { verdict: 'failed', jobs: 2 },
        { verdict: 'succeeded', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('node=3(failed:2,succeeded:1)');
  });

  it('keeps node tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Jobs-ledger rows need no side-ledger join: a readable jobs ledger
    // with no runner rows reports zero tallies, while an unreadable one
    // reports null — never an empty list claiming no verdicts recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_node_outcomes: 0, unknown_node_verdicts: [], unknown_unresolved: 0,
    });
    expect(report.proposals[0].evidence).toMatchObject({ node_outcomes_known: 0, node_verdicts: null });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_node_outcomes: null, unknown_node_verdicts: null, unknown_unresolved: null,
    });
  });

  it('never mints a node tally from wrong-schema rows, out-of-vocabulary verdicts or orphan jobIds', async () => {
    writeLedger([
      ...merged(20),
      event('synthetic-node-bad-1', 'alpha', 'code', 'VERIFIED'),
      // A plain finish row's outcome word is a merge-phase spelling,
      // never a node verdict — only the phm-node-runner.v1 schema joins.
      { job: 'synthetic-node-bad-1', lane: 'alpha', work_class: 'code', event: 'finish', outcome: 'succeeded' },
      event('synthetic-node-bad-2', 'alpha', 'code', 'VERIFIED'),
      nodeRow('synthetic-node-bad-2', 'completed'),
      event('synthetic-node-bad-3', 'alpha', 'code', 'VERIFIED'),
      // A runner row naming a jobId no outcome claims joins nothing —
      // the per-attempt `job` id never keys an outcome either.
      nodeRow('synthetic-node-ghost', 'succeeded'),
      event('synthetic-node-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4,
      // The orphan runner row folds as its own unclassified outcome.
      unclassified_outcomes: 1,
      unknown_node_outcomes: 0, unknown_node_verdicts: [],
      unknown_unresolved: 4,
    });
  });
});

describe('session-pool verdict evidence', () => {
  /** A fleet.session-pool.v1 finish row in the producer's own shape
   *  (src/core/fleet/session-pool.ts): `job` is the per-attempt id
   *  (<sessionId>:<n>) and `jobId` the logical queue id the fold keys —
   *  the attempt id must never mint an outcome of its own. */
  const poolRow = (jobId: string, outcome: string, extra: Record<string, unknown> = {}): object => ({
    schema: 'fleet.session-pool.v1', event: 'finish',
    job: 'sess-1:7', jobId, sessionId: 'sess-1',
    outcome, ...extra,
  });

  it('explains the missing merge verdict only for the recorded completed verdict', async () => {
    // Pooled tasks produce queue result references, not pull requests,
    // so merged stays null however the attempt ended — but the pool's
    // finish row is the fleet's recorded answer to "did the work run".
    // `completed` is the pool's terminal success — the same kind of
    // offloaded-path answer a node `succeeded` gives — so it explains
    // the missing merge verdict and leaves unknown_unresolved.
    // `lease-expiry` is transient by the producer's contract: the work
    // becomes routable again uncompleted, so the job's next attempt is
    // still unrecorded and it stays unresolved however the verdict
    // tallies, the same rule a `retry` launch_failed receipt follows.
    writeLedger([
      ...merged(20),
      event('synthetic-pool-ok', 'alpha', 'code', 'VERIFIED'),
      poolRow('synthetic-pool-ok', 'completed'),
      event('synthetic-pool-exp', 'alpha', 'code', 'VERIFIED'),
      poolRow('synthetic-pool-exp', 'lease-expiry'),
      // A plain in-flight job with no verdict stays unresolved.
      event('synthetic-pool-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 3, unclassified_outcomes: 0,
      unknown_session_pool_outcomes: 2,
      unknown_session_pool_completed: 1,
      unknown_session_pool_verdicts: [
        { verdict: 'completed', jobs: 1 },
        { verdict: 'lease-expiry', jobs: 1 },
      ],
      // The completed verdict explains its job; the lease-expiry job
      // and the plain in-flight job stay unresolved.
      unknown_unresolved: 2,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('session_pool_completed=1 publish_verdicts=0 launch_failures=0 unresolved=2');
    expect(out).toContain('session_pool_verdicts=completed:1,lease-expiry:1');
  });

  it('tallies session-pool verdicts per known group as advisory evidence without touching weight math', async () => {
    // A merged job can still carry a pool verdict — the job was
    // attempted through the session pool, then reached its merge
    // verdict through another path. The evidence shows how much of
    // the group's held-merge cohort survived pool execution; the
    // weight math still moves on held-merge rate alone.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-spool-k-${i}`);
    writeLedger(jobs.flatMap((job, i) => [
      event(job, 'alpha', 'code', 'MERGED'),
      ...(i < 2 ? [poolRow(job, 'lease-expiry')] : []),
      ...(i === 2 ? [poolRow(job, 'completed')] : []),
    ]));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      session_pool_outcomes_known: 3,
      session_pool_verdicts: [
        { verdict: 'lease-expiry', jobs: 2 },
        { verdict: 'completed', jobs: 1 },
      ],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('session_pool=3(lease-expiry:2,completed:1)');
  });

  it('keeps session-pool tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Jobs-ledger rows need no side-ledger join: a readable jobs ledger
    // with no pool rows reports zero tallies, while an unreadable one
    // reports null — never an empty list claiming no verdicts recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_session_pool_outcomes: 0, unknown_session_pool_verdicts: [],
      unknown_session_pool_completed: 0, unknown_unresolved: 0,
    });
    expect(report.proposals[0].evidence).toMatchObject({
      session_pool_outcomes_known: 0, session_pool_verdicts: null,
    });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_session_pool_outcomes: null, unknown_session_pool_verdicts: null,
      unknown_session_pool_completed: null, unknown_unresolved: null,
    });
  });

  it('never mints a session-pool tally from wrong-schema rows, out-of-vocabulary verdicts or orphan jobIds', async () => {
    writeLedger([
      ...merged(20),
      event('synthetic-spool-bad-1', 'alpha', 'code', 'VERIFIED'),
      // A plain finish row's outcome word is a merge-phase spelling,
      // never a pool verdict — only the fleet.session-pool.v1 schema
      // joins, and only on its `finish` event.
      { job: 'synthetic-spool-bad-1', lane: 'alpha', work_class: 'code', event: 'finish', outcome: 'completed' },
      event('synthetic-spool-bad-2', 'alpha', 'code', 'VERIFIED'),
      poolRow('synthetic-spool-bad-2', 'done'),
      { schema: 'fleet.session-pool.v1', event: 'launch', job: 'synthetic-spool-bad-2:x', jobId: 'synthetic-spool-bad-2', outcome: 'completed' },
      event('synthetic-spool-bad-3', 'alpha', 'code', 'VERIFIED'),
      // A pool row naming a jobId no outcome claims joins nothing —
      // the per-attempt `job` id never keys an outcome either.
      poolRow('synthetic-spool-ghost', 'completed'),
      event('synthetic-spool-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4,
      // The orphan pool row folds as its own unclassified outcome.
      unclassified_outcomes: 1,
      unknown_session_pool_outcomes: 0, unknown_session_pool_verdicts: [],
      unknown_session_pool_completed: 0,
      unknown_unresolved: 4,
    });
  });
});

describe('publish-station verdict evidence', () => {
  /** A jobs.jsonl publish-station row in reap-one.sh's own shape: the
   *  publish/published event carries the station's recorded `class`
   *  verdict — `pr`/`archived`/`empty`/`denied`/`unknown`/`abort_<word>`.
   *  The job's work_class/lane classification comes from its own event
   *  row, like the node-runner verdicts. */
  const publishRow = (jobId: string, publishClass: string): object => ({
    job: jobId, event: 'publish', phase: 'PUBLISHED', class: publishClass,
  });

  it('explains the missing merge verdict for recorded non-PR publish dispositions', async () => {
    // The publish station's verdict is the job's own answer to "did a
    // pull request get produced": empty/archived/denied/abort_* are
    // recorded dispositions that produced no PR, so they explain the
    // missing merge verdict the same way a failure classification
    // does and leave unknown_unresolved. `pr` means a PR opened and
    // the merge verdict is legitimately pending; `unknown` and an
    // unrecognized bounded label carry no recorded disposition — both
    // stay unresolved however the class tallies.
    writeLedger([
      ...merged(20),
      event('synthetic-pub-empty', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-empty', 'empty'),
      event('synthetic-pub-arch', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-arch', 'archived'),
      event('synthetic-pub-deny', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-deny', 'denied'),
      event('synthetic-pub-abort', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-abort', 'abort_secret_shape'),
      event('synthetic-pub-pr', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-pr', 'pr'),
      event('synthetic-pub-unk', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-unk', 'unknown'),
      event('synthetic-pub-drift', 'alpha', 'code', 'VERIFIED'),
      publishRow('synthetic-pub-drift', 'pending'),
      // A plain in-flight job with no publish verdict stays unresolved.
      event('synthetic-pub-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 8, unclassified_outcomes: 0,
      unknown_publish_verdicts: 4,
      unknown_publish_classes: [
        { publish_class: 'abort_secret_shape', jobs: 1 },
        { publish_class: 'archived', jobs: 1 },
        { publish_class: 'denied', jobs: 1 },
        { publish_class: 'empty', jobs: 1 },
        { publish_class: 'pending', jobs: 1 },
        { publish_class: 'pr', jobs: 1 },
        { publish_class: 'unknown', jobs: 1 },
      ],
      unknown_unresolved: 4,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('publish_verdicts=4 launch_failures=0 unresolved=4');
    expect(out).toContain('publish_classes=abort_secret_shape:1,archived:1,denied:1,empty:1,pending:1,pr:1,unknown:1');
  });

  it('keeps publish tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Publish verdicts are jobs-ledger rows like the skip, keep-queued
    // and node verdicts — no side-ledger join — so a readable jobs
    // ledger with no publish rows reports zero tallies, while an
    // unreadable one reports null, never an empty list claiming no
    // verdicts were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_publish_verdicts: 0, unknown_publish_classes: [], unknown_unresolved: 0,
    });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_publish_verdicts: null, unknown_publish_classes: null, unknown_unresolved: null,
    });
  });
});

describe('launch-failure receipt evidence', () => {
  /** A jobs.jsonl launch_failed row in dispatchd's own shape
   *  (contrib/mac/dispatchd.py launch_failed()): the fixed `reason`
   *  label, the retryability `class`, the `action` (`retry` requeues
   *  the line under backoff, `give_up` drops it) and the cumulative
   *  `attempt` count. The job's work_class/lane classification comes
   *  from its own event row, like the publish verdicts. */
  const launchFailRow = (job: string, extra: Record<string, unknown>): object =>
    ({ job, lane: 'alpha', work_class: 'code', event: 'launch_failed', ...extra });

  it('tallies recorded launch deaths inside the unknown cohort without resolving them', async () => {
    // The launch_failed receipt is attempt evidence, not a standing
    // verdict: the fold keeps the newest recognized row and a later
    // successful launch does not supersede it, so a `retry` receipt is
    // transient backoff — the job requeued and its next attempt's
    // outcome is still unrecorded — and the tallies are diagnostic
    // context like the slot-throttle detection, never a reduction of
    // unknown_unresolved. A `give_up` receipt explains only through
    // the reason its failure_class already feeds. Class and action
    // join only inside their closed vocabularies.
    writeLedger([
      ...merged(20),
      // A merged job's own launch death never enters the unknown cohort.
      launchFailRow('synthetic-MERGED-alpha-code-0', { reason: 'launch_timeout', class: 'retryable', action: 'retry', attempt: 1 }),
      // Two transient retry receipts: classified launch deaths the
      // fleet requeued — both stay unresolved however the receipt tallies.
      launchFailRow('synthetic-lf-retry-0', { reason: 'launch_timeout', class: 'retryable', action: 'retry', attempt: 1 }),
      launchFailRow('synthetic-lf-retry-1', { reason: 'provider_unavailable', class: 'retryable', action: 'retry', attempt: 2 }),
      // A give_up receipt: the reason joins failure_class, so the job
      // is explained the same way every dead launch is — and it still
      // tallies here as recorded launch-death evidence.
      launchFailRow('synthetic-lf-giveup', { reason: 'authentication', class: 'permanent', action: 'give_up', attempt: 1 }),
      // A receipt missing class/action joins the count and reason
      // tally alone — the fold's closed vocabularies drop the rest.
      launchFailRow('synthetic-lf-bare', { reason: 'resource_exhausted' }),
      // Rows that never mint a receipt: launch_terminal is not
      // launch_failed, an unbounded reason skips the row entirely,
      // and out-of-vocabulary class/action words drop to null without
      // discarding the recorded reason.
      { job: 'synthetic-lf-terminal', lane: 'alpha', work_class: 'code', event: 'launch_terminal', reason: 'launcher-exited' },
      launchFailRow('synthetic-lf-drift', { reason: 'has space', class: 'retryable', action: 'retry' }),
      launchFailRow('synthetic-lf-weird', { reason: 'launch_timeout', class: 'sideways', action: 'maybe' }),
      // A plain in-flight job stays unresolved with no receipt tallies.
      event('synthetic-lf-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 8, unclassified_outcomes: 0,
      unknown_launch_failures: 5,
      unknown_launch_fail_reasons: [
        { reason: 'launch_timeout', jobs: 2 },
        { reason: 'authentication', jobs: 1 },
        { reason: 'provider_unavailable', jobs: 1 },
        { reason: 'resource_exhausted', jobs: 1 },
      ],
      unknown_launch_fail_classes: [
        { class: 'retryable', jobs: 2 },
        { class: 'permanent', jobs: 1 },
      ],
      unknown_launch_fail_actions: [
        { action: 'retry', jobs: 2 },
        { action: 'give_up', jobs: 1 },
      ],
      // Only the give_up reason explains through failure_class; every
      // other unexplained job — retry receipts included — stays
      // unresolved however its launch history reads.
      unknown_failure_classes: [{ failure_class: 'authentication', jobs: 1 }],
      unknown_unresolved: 7,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('launch_failures=5 unresolved=7');
    expect(out).toContain('launch_fail_reasons=launch_timeout:2,authentication:1,provider_unavailable:1,resource_exhausted:1');
    expect(out).toContain('launch_fail_classes=retryable:2,permanent:1');
    expect(out).toContain('launch_fail_actions=retry:2,give_up:1');
  });

  it('keeps launch-failure tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Launch-failed receipts are jobs-ledger rows like the skip,
    // keep-queued, node and publish verdicts — no side-ledger join —
    // so a readable jobs ledger with no launch_failed rows reports
    // zero tallies, while an unreadable one reports null, never an
    // empty list claiming no launch deaths were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_launch_failures: 0,
      unknown_launch_fail_reasons: [],
      unknown_launch_fail_classes: [],
      unknown_launch_fail_actions: [],
      unknown_unresolved: 0,
    });

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_launch_failures: null,
      unknown_launch_fail_reasons: null,
      unknown_launch_fail_classes: null,
      unknown_launch_fail_actions: null,
      unknown_unresolved: null,
    });
  });
});

describe('claude-recovery spawn link evidence', () => {
  /** A jobs.jsonl claude_recovery row in dispatchd's own shape
   *  (contrib/mac/dispatchd.py metric()): `job` is the spawned -CR1
   *  child, `parent_job` the job it retries; `line`/`source`/`done`/
   *  `evidence` are spawn payload the outcome fold never reads. */
  const recoveryRow = (child: string, parent: string, extra: Record<string, unknown> = {}): object => ({
    event: 'claude_recovery', job: child, parent_job: parent,
    reason: 'claude_exit_1_empty_repeated', done: false,
    line: `${child}\tclaude\twork\tsrc\tprompt-${child}.md`, source: `/prompts/${parent}.md`,
    evidence: [
      { ts: '2026-11-20T00:00:00Z', lane: 'claude', exit_code: 1, empty: true, repo: 'ashlrai/phantom' },
      { ts: '2026-11-20T01:00:00Z', lane: 'claude', exit_code: 1, empty: true, repo: 'ashlrai/phantom' },
    ],
    ...extra,
  });

  it('joins the spawn link on both sides of the retry pair and never reads the spawn payload', () => {
    const fold = foldRouterOutcomes([
      JSON.stringify(event('synthetic-rec-parent', 'claude', 'code', 'CLOSED', { exit_code: 1, empty: true })),
      JSON.stringify(recoveryRow('synthetic-rec-parent-CR1', 'synthetic-rec-parent')),
      JSON.stringify(event('synthetic-rec-parent-CR1', 'claude', 'code', 'MERGED')),
      JSON.stringify(event('synthetic-rec-plain', 'claude', 'code', 'MERGED')),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map(o => [o.job_id, o]));
    // The row's `job` names the child: the link joins the child's
    // outcome while the parent side marks only the resolved parent.
    expect(byId.get('synthetic-rec-parent-CR1')).toMatchObject({
      recovery_parent: 'synthetic-rec-parent',
      recovery_reason: 'claude_exit_1_empty_repeated',
      spawned_recovery: null, spawned_recovery_child: null,
      merged: true,
    });
    expect(byId.get('synthetic-rec-parent')).toMatchObject({
      spawned_recovery: true,
      spawned_recovery_child: 'synthetic-rec-parent-CR1',
      recovery_parent: null, recovery_reason: null,
      merged: false,
    });
    expect(byId.get('synthetic-rec-plain')).toMatchObject({
      recovery_parent: null, recovery_reason: null,
      spawned_recovery: null, spawned_recovery_child: null,
    });
  });

  it('skips malformed links, self-parents and foreign events without minting evidence', () => {
    const fold = foldRouterOutcomes([
      // A parent_job outside the bounded job-id shape skips the row entirely.
      JSON.stringify(recoveryRow('synthetic-rec-bad-1', 'bad parent!')),
      // A self-parent link is meaningless and never joins.
      JSON.stringify(recoveryRow('synthetic-rec-bad-2', 'synthetic-rec-bad-2')),
      // A reason outside the bounded label shape still records the link
      // with reason null — the spawn fact stands, the label drops.
      JSON.stringify(recoveryRow('synthetic-rec-bad-3', 'synthetic-rec-parent-x', { reason: 'NOT A LABEL!!' })),
      // A lookalike event name never joins.
      JSON.stringify({ event: 'claude_recovery_v2', job: 'synthetic-rec-bad-4', parent_job: 'synthetic-rec-parent-x', reason: 'x' }),
      // A recovery row naming a parent the window never resolved marks
      // nothing on the parent side — side rows never mint outcomes.
      JSON.stringify(recoveryRow('synthetic-rec-orphan-CR1', 'synthetic-rec-ghost')),
      JSON.stringify(event('synthetic-rec-bad-3', 'claude', 'code', 'MERGED')),
      JSON.stringify(event('synthetic-rec-orphan-CR1', 'claude', 'code', 'MERGED')),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map(o => [o.job_id, o]));
    expect(byId.has('synthetic-rec-ghost')).toBe(false);
    expect(byId.get('synthetic-rec-bad-1')).toMatchObject({ recovery_parent: null, recovery_reason: null });
    expect(byId.get('synthetic-rec-bad-2')).toMatchObject({ recovery_parent: null, recovery_reason: null });
    expect(byId.get('synthetic-rec-bad-3')).toMatchObject({
      recovery_parent: 'synthetic-rec-parent-x', recovery_reason: null,
    });
    expect(byId.get('synthetic-rec-bad-4')).toMatchObject({ recovery_parent: null, recovery_reason: null });
    expect(byId.get('synthetic-rec-orphan-CR1')).toMatchObject({
      recovery_parent: 'synthetic-rec-ghost',
      recovery_reason: 'claude_exit_1_empty_repeated',
    });
  });

  it('lets the newest recognized recovery row stand for the child', () => {
    const fold = foldRouterOutcomes([
      JSON.stringify(recoveryRow('synthetic-rec-new-CR1', 'synthetic-rec-old')),
      JSON.stringify(recoveryRow('synthetic-rec-new-CR1', 'synthetic-rec-new')),
      JSON.stringify(event('synthetic-rec-new-CR1', 'claude', 'code', 'MERGED')),
      JSON.stringify(event('synthetic-rec-old', 'claude', 'code', 'CLOSED')),
      JSON.stringify(event('synthetic-rec-new', 'claude', 'code', 'CLOSED')),
    ].join('\n'));
    const byId = new Map(fold.outcomes.map(o => [o.job_id, o]));
    expect(byId.get('synthetic-rec-new-CR1')).toMatchObject({
      recovery_parent: 'synthetic-rec-new', recovery_reason: 'claude_exit_1_empty_repeated',
    });
    // Both parents keep their own recorded spawn receipts — each row
    // named its parent — while the child's standing link is the newest.
    expect(byId.get('synthetic-rec-old')?.spawned_recovery).toBe(true);
    expect(byId.get('synthetic-rec-new')?.spawned_recovery).toBe(true);
  });

  it('tallies recovery children and spawned parents per known group as advisory evidence', async () => {
    // Two of the group's twenty known outcomes are -CR1 recovery
    // children; two other known outcomes provably spawned one. The
    // tallies are attempt provenance — the held-merge weight math
    // still moves on held-merge rate alone.
    writeLedger([
      event('synthetic-rec-k-parent-a', 'claude', 'code', 'CLOSED', { exit_code: 1, empty: true }),
      recoveryRow('synthetic-rec-k-child-a-CR1', 'synthetic-rec-k-parent-a'),
      event('synthetic-rec-k-child-a-CR1', 'claude', 'code', 'MERGED'),
      event('synthetic-rec-k-parent-b', 'claude', 'code', 'CLOSED', { exit_code: 1, empty: true }),
      recoveryRow('synthetic-rec-k-child-b-CR1', 'synthetic-rec-k-parent-b'),
      event('synthetic-rec-k-child-b-CR1', 'claude', 'code', 'CLOSED'),
      ...merged(16).map((r, i) => event(`synthetic-rec-k-f-${i}`, 'claude', 'code', 'MERGED')),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ known_outcomes: 20, unknown_outcomes: 0 });
    const p = report.proposals[0];
    expect(p).toMatchObject({ status: 'proposed', proposed_weight: 0.6, known_n: 20 });
    expect(p.evidence).toMatchObject({
      recovery_children_known: 2,
      recovery_reasons: [{ reason: 'claude_exit_1_empty_repeated', jobs: 2 }],
      spawned_recovery_known: 2,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('recovery_children=2(claude_exit_1_empty_repeated:2)');
    expect(out).toContain('spawned_recovery=2');
  });

  it('keeps recovery tallies at real zero coverage when no spawn row stands', async () => {
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report.proposals[0].evidence).toMatchObject({
      recovery_children_known: 0, recovery_reasons: null, spawned_recovery_known: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('recovery_children=');
    expect(out).not.toContain('spawned_recovery=');
  });
});

describe('claim lane-override evidence', () => {
  /** A claim row carrying the dispatch routing decision — the lane the
   *  launch ran on, the hinted lane it left and the recorded reason;
   *  `blocked` adds the market's rejected-preferred-lane reason_codes
   *  the claim spreads as lane_hint_blocked_by (an explicit [] records
   *  the market's "nothing blocked it" verdict). */
  const claim = (job: string, lane: string, hint: string | null, reason: string | null, blocked?: string[]): object => ({
    job, event: 'claim', lane,
    ...(hint === null ? {} : { lane_hint: hint }),
    ...(reason === null ? {} : { lane_override: reason }),
    ...(blocked === undefined ? {} : { lane_hint_blocked_by: blocked }),
  });

  it('tallies unknown-cohort lane-override verdicts diagnostically without reducing unresolved', async () => {
    // The claim's recorded routing verdict is queue-side context like the
    // market reason/rejection tallies: it names how the unexplained jobs
    // were dispatched — off-hint for a recorded reason, with the refused
    // lane's blocking codes beside it — but a job still awaiting its
    // merge verdict stays unresolved however the claim routed it.
    writeLedger([
      ...merged(20),
      // A known-cohort override joins the group's evidence, never the
      // unknown tallies.
      claim('synthetic-ovr-known', 'alpha', 'devin', 'resource_fit', ['quota_exhausted']),
      event('synthetic-ovr-known', 'alpha', 'code', 'MERGED'),
      claim('synthetic-ovr-a', 'alpha', 'devin', 'resource_fit', ['quota_exhausted', 'saturated']),
      event('synthetic-ovr-a', 'alpha', 'code', 'VERIFIED'),
      claim('synthetic-ovr-b', 'alpha', 'codex', 'resource_fit', ['quota_exhausted']),
      event('synthetic-ovr-b', 'alpha', 'code', 'VERIFIED'),
      // A batch_session override records no market blocking list — the
      // member moved lanes with its session — so it tallies the reason
      // but no block.
      { job: 'synthetic-ovr-c', event: 'batch_claim', batch: 'RQ-BATCH-ovr', lane: 'alpha', lane_hint: 'alpha', lane_override: 'batch_session' },
      event('synthetic-ovr-c', 'alpha', 'code', 'VERIFIED'),
      // A recorded empty blocking list is the market's "nothing blocked
      // it" verdict — the override counts, the block does not.
      claim('synthetic-ovr-d', 'alpha', 'devin', 'preferred_lane_fallback', []),
      event('synthetic-ovr-d', 'alpha', 'code', 'VERIFIED'),
      // An on-hint claim records no override and a plain in-flight job
      // records no claim at all — both stay unrecorded.
      claim('synthetic-ovr-e', 'alpha', null, null),
      event('synthetic-ovr-e', 'alpha', 'code', 'VERIFIED'),
      event('synthetic-ovr-open', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 21, unknown_outcomes: 6, unclassified_outcomes: 0,
      unknown_lane_overrides: 4,
      unknown_lane_override_reasons: [
        { reason: 'resource_fit', jobs: 2 },
        { reason: 'batch_session', jobs: 1 },
        { reason: 'preferred_lane_fallback', jobs: 1 },
      ],
      unknown_lane_blocked: 2,
      unknown_lane_blocked_reasons: [
        { reason: 'quota_exhausted', jobs: 2 },
        { reason: 'saturated', jobs: 1 },
      ],
      // All six unknowns stay unresolved — the override receipts are
      // diagnostic context, never a terminal verdict.
      unknown_unresolved: 6,
    });
    // The known cohort's override stays in its group's evidence only.
    expect(report.proposals[0].evidence).toMatchObject({
      lane_overrides_known: 1, lane_override_reasons: [{ reason: 'resource_fit', jobs: 1 }],
      lane_blocked_known: 1, lane_blocked_reasons: [{ reason: 'quota_exhausted', jobs: 1 }],
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('unresolved=6 lane_overrides=4(resource_fit:2,batch_session:1,preferred_lane_fallback:1) lane_blocked=2(quota_exhausted:2,saturated:1)');
  });

  it('keeps lane-override tallies real whenever the jobs read succeeded and null when it did not', async () => {
    // Jobs-ledger rows need no side-ledger join: a readable jobs ledger
    // with no overrides reports zero tallies, while an unreadable one
    // reports null — never an empty list claiming none were recorded.
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_lane_overrides: 0, unknown_lane_override_reasons: [],
      unknown_lane_blocked: 0, unknown_lane_blocked_reasons: [],
      unknown_unresolved: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('lane_overrides=');
    expect(out).not.toContain('lane_blocked=');

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_lane_overrides: null, unknown_lane_override_reasons: null,
      unknown_lane_blocked: null, unknown_lane_blocked_reasons: null,
      unknown_unresolved: null,
    });
  });
});

describe('attempt-coverage evidence', () => {
  const HEX_A = 'a'.repeat(64);
  const HEX_B = 'b'.repeat(64);
  const HEX_C = 'c'.repeat(64);
  const BASE_SHA = 'd'.repeat(40);

  it('tallies claim coverage, identity digests and repeats, and inferred publish verdicts per group', async () => {
    writeLedger([
      ...merged(20),
      // A claimed known-cohort job carrying all four identity digests —
      // the claim_identity spread dispatchd stamps on claim rows.
      { job: 'synthetic-att-a', event: 'claim', lane: 'alpha',
        task_hash: HEX_A, prompt_hash: HEX_B, base_sha: BASE_SHA, rebase_hash: HEX_C },
      event('synthetic-att-a', 'alpha', 'code', 'MERGED'),
      // A second job sharing att-a's task identity — the group's merge
      // evidence counts the same recorded task twice, the repeat share
      // the per-group tally exists to show.
      { job: 'synthetic-att-b', event: 'claim', lane: 'alpha', task_hash: HEX_A },
      event('synthetic-att-b', 'alpha', 'code', 'MERGED'),
      // A claimed job with no recorded identity digests and a measured
      // (non-inferred) publish verdict.
      { job: 'synthetic-att-c', event: 'claim', lane: 'alpha' },
      event('synthetic-att-c', 'alpha', 'code', 'MERGED'),
      { job: 'synthetic-att-c', event: 'publish', lane: 'alpha', class: 'pr' },
      // An unclaimed merged job — no claim row survived the retained
      // window, so claimed reads false: merge evidence without claim
      // coverage.
      event('synthetic-att-d', 'alpha', 'code', 'MERGED'),
      // A merged job whose standing publish verdict row carried the
      // reaper's inferred-empty tag — the fold records the flag
      // verbatim beside the class.
      event('synthetic-att-e', 'alpha', 'code', 'MERGED'),
      { job: 'synthetic-att-e', event: 'publish', lane: 'alpha', class: 'empty', inferred: true },
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0]).toMatchObject({ known_n: 25 });
    expect(report.proposals[0].evidence).toMatchObject({
      claimed_known: 3,
      task_hash_known: 2, task_hash_repeat_jobs: 2,
      prompt_hash_known: 1, prompt_hash_repeat_jobs: 0,
      rebase_hash_known: 1, rebase_hash_repeat_jobs: 0,
      base_sha_known: 1,
      publish_inferred: 1,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('claimed=3');
    expect(out).toContain('task_hash=2(repeat:2)');
    expect(out).toContain('prompt_hash=1');
    expect(out).toContain('rebase_hash=1');
    expect(out).toContain('base_sha=1');
    expect(out).toContain('publish_inferred=1');
  });

  it('tallies unknown-cohort claim coverage, cover cites and inferred publish verdicts without reducing unresolved', async () => {
    writeLedger([
      ...merged(20),
      // A claimed in-flight job — the claim receipt survived the
      // retained window while its merge verdict stayed unrecorded.
      { job: 'synthetic-uc-a', event: 'claim', lane: 'alpha' },
      event('synthetic-uc-a', 'alpha', 'code', 'VERIFIED'),
      // An unclaimed in-flight job — no claim row in the window.
      event('synthetic-uc-b', 'alpha', 'code', 'VERIFIED'),
      // A keep-queued defer citing another attempt as its cover.
      { job: 'synthetic-uc-c', event: 'dispatch_deferred', lane: 'alpha', reason: 'duplicate-request', repeatOf: 'synthetic-cover-1' },
      event('synthetic-uc-c', 'alpha', 'code', 'VERIFIED'),
      // A self-cover defer — the cover names the job's own in-flight
      // attempt, excluded the same way the cover fold's self_links
      // rule keeps it out of cover verdicts.
      { job: 'synthetic-uc-d', event: 'dispatch_deferred', lane: 'alpha', reason: 'active-attempt', repeatOf: 'synthetic-uc-d' },
      event('synthetic-uc-d', 'alpha', 'code', 'VERIFIED'),
      // A defer with no recorded cover cite.
      { job: 'synthetic-uc-e', event: 'dispatch_deferred', lane: 'alpha', reason: 'recut-in-flight' },
      event('synthetic-uc-e', 'alpha', 'code', 'VERIFIED'),
      // A terminal no-op citing its covering prior attempt.
      { job: 'synthetic-uc-f', phase: 'DONE-NOOP', lane: 'alpha', reason: 'already-merged', repeatOf: 'synthetic-prior-9' },
      event('synthetic-uc-f', 'alpha', 'code', 'VERIFIED'),
      // An inferred-empty publish verdict — the reaper's heuristic
      // guess, the weaker evidence class.
      { job: 'synthetic-uc-g', event: 'publish', lane: 'alpha', class: 'empty', inferred: true },
      event('synthetic-uc-g', 'alpha', 'code', 'VERIFIED'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 7,
      unknown_claimed: 1,
      unknown_deferred: 3, unknown_defer_covered: 1,
      unknown_noop: 1, unknown_noop_covered: 1,
      unknown_publish_inferred: 1,
      // Only the two verdict-less jobs stay unresolved: the defers and
      // the no-op are explained verdicts and the inferred-empty publish
      // explains its missing merge verdict — the new tallies are
      // diagnostic context, never a reduction of the remainder.
      unknown_unresolved: 2,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('unresolved=2');
    expect(out).toContain('claimed=1');
    expect(out).toContain('defer_covered=1');
    expect(out).toContain('noop_covered=1');
    expect(out).toContain('publish_inferred=1');
  });

  it('keeps attempt-coverage tallies real whenever the jobs read succeeded and null when it did not', async () => {
    writeLedger(merged(20));
    const { report } = await runJson();
    expect(report).toMatchObject({
      unknown_claimed: 0, unknown_defer_covered: 0,
      unknown_noop_covered: 0, unknown_publish_inferred: 0,
      unknown_unresolved: 0,
    });
    expect(report.proposals[0].evidence).toMatchObject({
      claimed_known: 0, task_hash_known: 0, task_hash_repeat_jobs: 0,
      prompt_hash_known: 0, prompt_hash_repeat_jobs: 0,
      rebase_hash_known: 0, rebase_hash_repeat_jobs: 0,
      base_sha_known: 0, publish_inferred: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('claimed=');
    expect(out).not.toContain('task_hash=');
    expect(out).not.toContain('publish_inferred=');

    rmSync(ledgerPath());
    const missing = await runJson();
    expect(missing.code).toBe(1);
    expect(missing.report).toMatchObject({
      unknown_claimed: null, unknown_defer_covered: null,
      unknown_noop_covered: null, unknown_publish_inferred: null,
      unknown_unresolved: null,
    });
  });
});

describe('merge-queue evidence', () => {
  it('tallies merge-events observations per known group as advisory evidence', async () => {
    // Twenty merged jobs each claim a distinct canonical PR; four of those
    // PRs carry recorded merge-queue observations. The evidence is
    // post-publish queue-side context — the held-merge weight math never
    // reads it.
    const jobs = Array.from({ length: 20 }, (_, i) => `synthetic-mq-k-${i}`);
    writeLedger(jobs.map((job, i) =>
      event(job, 'alpha', 'code', 'MERGED', { pr_url: `https://github.com/ashlrai/phantom/pull/${100 + i}` })));
    writeMergeEvents([
      // PR 100: a full friction history — two distinct blockers, an
      // unrelated and a required check failure, a conflict, a retry
      // pair, a recut and the merge terminal.
      mergeEvent(100, 'opened'), mergeEvent(100, 'queued'),
      mergeEvent(100, 'blocked', { reason: 'required_checks' }),
      mergeEvent(100, 'blocked', { reason: 'review' }),
      mergeEvent(100, 'check_observed', { conclusion: 'failure', required: false }),
      mergeEvent(100, 'check_observed', { conclusion: 'failure', required: true }),
      mergeEvent(100, 'conflict'),
      mergeEvent(100, 'retry_requested', { head_sha: 'abc123' }),
      mergeEvent(100, 'retry_failed', { head_sha: 'abc123' }),
      mergeEvent(100, 'recut_requested', { head_sha: 'abc123' }),
      mergeEvent(100, 'merged'),
      // PR 101: a repeated blocker reason counts once per job, and the
      // last auto-merge toggle in append order stands.
      mergeEvent(101, 'blocked', { reason: 'queue' }),
      mergeEvent(101, 'blocked', { reason: 'queue' }),
      mergeEvent(101, 'auto_merge_enabled'),
      mergeEvent(101, 'auto_merge_disabled'),
      // PR 102: a bare observation joins coverage with zero friction.
      mergeEvent(102, 'opened'),
      // PR 103: passing checks only — events counted, no friction tallies,
      // plus the observer's checks_passed boundary verdict.
      mergeEvent(103, 'check_observed', { conclusion: 'success', required: true }),
      mergeEvent(103, 'checks_passed'),
      mergeEvent(103, 'eligible'),
      // Rows that fail the merge-latency validation never join.
      mergeEvent(103, 'blocked'),                                    // missing reason
      mergeEvent(103, 'blocked', { reason: 'sideways' }),            // out-of-vocabulary reason
      mergeEvent(103, 'check_observed', { conclusion: 'green' }),    // bad conclusion
      { repo: 'ashlrai/phantom', pr: 103, type: 'queued' },          // missing at
      { repo: 'not a repo', pr: 103, type: 'queued', at: '2026-11-21T00:00:00Z' },
      // A PR no outcome claims unambiguously joins nothing.
      mergeEvent(999, 'blocked', { reason: 'conflict' }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    const p = report.proposals[0];
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      merge_queue_known: 4,
      merge_queue_blocked_known: 2,
      merge_queue_blocked_reasons: [
        { reason: 'queue', jobs: 1 },
        { reason: 'required_checks', jobs: 1 },
        { reason: 'review', jobs: 1 },
      ],
      merge_queue_check_failures_known: 1,
      merge_queue_required_check_failures_known: 1,
      merge_queue_checks_passed_known: 1,
      merge_queue_conflicts_known: 1,
      merge_queue_retries_known: 1,
      merge_queue_recuts_known: 1,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('merge_events=read');
    expect(out).toContain('merge_queue=4(blocked:2[queue:1,required_checks:1,review:1],' +
      'check_failures:1,required_check_failures:1,checks_passed:1,conflicts:1,retries:1,recuts:1)');
  });

  it('tallies unknown-cohort merge-queue diagnostics without reducing unresolved', async () => {
    // Merge-queue observations are queue-side context like the market
    // verdicts: they explain what the merge queue was doing with the PR
    // while the merge verdict stayed unrecorded — never a resolution.
    writeLedger([
      ...merged(20),
      event('synthetic-mq-u-0', 'alpha', 'code', 'VERIFIED', { pr_url: 'https://github.com/ashlrai/phantom/pull/200' }),
      event('synthetic-mq-u-1', 'alpha', 'code', 'VERIFIED', { pr_url: 'https://github.com/ashlrai/phantom/pull/201' }),
      // No canonical PR claim: merge-events rows can never join it.
      event('synthetic-mq-u-2', 'alpha', 'code', 'VERIFIED'),
      // A claim on a PR with no recorded events stays unjoined.
      event('synthetic-mq-u-3', 'alpha', 'code', 'VERIFIED', { pr_url: 'https://github.com/ashlrai/phantom/pull/202' }),
    ]);
    writeMergeEvents([
      mergeEvent(200, 'blocked', { reason: 'conflict' }),
      mergeEvent(200, 'check_observed', { conclusion: 'failure', required: true }),
      mergeEvent(200, 'retry_requested'),
      mergeEvent(201, 'opened'),
      mergeEvent(201, 'checks_passed'),
      mergeEvent(201, 'recut_requested'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      known_outcomes: 20, unknown_outcomes: 4, unclassified_outcomes: 0,
      merge_events_state: 'read', merge_events_truncated: false,
      unknown_merge_queue: 2,
      unknown_merge_queue_blocked: 1,
      unknown_merge_queue_blocked_reasons: [{ reason: 'conflict', jobs: 1 }],
      unknown_merge_queue_check_failures: 1,
      unknown_merge_queue_required_check_failures: 1,
      unknown_merge_queue_checks_passed: 1,
      unknown_merge_queue_conflicts: 0,
      unknown_merge_queue_retries: 1,
      unknown_merge_queue_recuts: 1,
      // Every unresolved job stays unresolved however the queue treated
      // its PR — merge_queue never feeds the remainder.
      unknown_unresolved: 4,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('merge_queue=2(blocked:1[conflict:1],' +
      'check_failures:1,required_check_failures:1,checks_passed:1,conflicts:0,retries:1,recuts:1)');
    expect(out).toContain('unresolved=4');
  });

  it('reports merge-queue tallies null when the merge-events ledger was not read', async () => {
    // No merge-events.jsonl: queue coverage is unknown, so the tallies are
    // null — never an empty list claiming no merge friction was recorded.
    writeLedger([
      ...merged(20),
      event('synthetic-mq-u-0', 'alpha', 'code', 'VERIFIED', { pr_url: 'https://github.com/ashlrai/phantom/pull/300' }),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', merge_events_state: 'missing', merge_events_truncated: false,
      unknown_merge_queue: null, unknown_merge_queue_blocked: null,
      unknown_merge_queue_blocked_reasons: null,
      unknown_merge_queue_check_failures: null,
      unknown_merge_queue_required_check_failures: null,
      unknown_merge_queue_checks_passed: null,
      unknown_merge_queue_conflicts: null,
      unknown_merge_queue_retries: null, unknown_merge_queue_recuts: null,
    });
    expect(report.proposals[0].evidence).toMatchObject({ merge_queue_known: 0, merge_queue_blocked_reasons: null });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('merge_events=missing');
    expect(out).toContain('merge-event coverage: merge-events.jsonl missing');
    expect(out).not.toContain('merge_queue=');
  });
});

describe('reward-signal evidence', () => {
  it('withholds a reward from another repository and accepts compatible legacy labels', async () => {
    const labels = ['another-owner/phantom', 'ashlrai/lexicon', 'AshlrAI/Phantom', 'phantom', null];
    writeLedger(labels.map((repo, index) => event(`reward-repo-${index}`, 'alpha', 'code', 'VERIFIED', { repo })));
    writeRewardSignals(labels.map((_, index) => ({
      ...rewardRow(`reward-repo-${index}`, true, 2),
      cost: { pctUsedDelta: 2, costUsd: 3 },
    })));

    const read = await readRouterOutcomes({ runsDir: runs, ashlarDir: join(root, 'ashlr'), authorityEvidence: null });
    expect(read.reward_state).toBe('read');
    expect(read.outcomes).toHaveLength(labels.length);
    const outcomes = new Map(read.outcomes.map(outcome => [outcome.job_id, outcome]));
    for (const index of [0, 1]) {
      expect(outcomes.get(`reward-repo-${index}`)).toMatchObject({
        repo: labels[index], merged: null, ttm_s: null, ci_wall_s: null, cost_usd: null, pool_pct_used: null,
      });
    }
    for (const index of [2, 3, 4]) {
      expect(outcomes.get(`reward-repo-${index}`)).toMatchObject({
        repo: labels[index] ?? 'ashlrai/phantom', merged: true, ttm_s: 3600, ci_wall_s: 600, cost_usd: 3, pool_pct_used: 2,
      });
    }
  });

  it('lets reward rows resolve merge verdicts the jobs window dropped and supplies pool_pct_used', async () => {
    // 15 jobs-ledger merges plus 5 jobs whose terminal verdicts only the
    // reward substrate still records — the retained jobs tail dropped
    // their outcome rows, the reward ledger persisted them.
    writeLedger([...merged(15), ...unknown(5)]);
    writeRewardSignals([
      rewardRow('synthetic-VERIFIED-alpha-code-0', true, 1),
      rewardRow('synthetic-VERIFIED-alpha-code-1', true, 2),
      rewardRow('synthetic-VERIFIED-alpha-code-2', true, 3),
      rewardRow('synthetic-VERIFIED-alpha-code-3', false, 4),
      rewardRow('synthetic-VERIFIED-alpha-code-4', false, null),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      reward_state: 'read', reward_truncated: false,
      known_outcomes: 20, unknown_outcomes: 0, unclassified_outcomes: 0,
    });
    expect(report.proposals).toHaveLength(1);
    const p = report.proposals[0];
    // 18 held merges of 20 known: the reward verdicts moved five jobs
    // out of the unknown cohort and into real merge evidence.
    expect(p).toMatchObject({ work_class: 'code', lane: 'alpha', known_n: 20, status: 'proposed', proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({
      pool_pct_used_known: 4, pool_pct_used_mean: 2.5,
      ttm_known: 3, ttm_s_mean: 3600,
      ci_wall_known: 5, ci_wall_s_mean: 600,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('reward=read');
    expect(out).toContain('pool_pct_used=2.5(4)');
  });

  it('keeps the jobs-ledger verdict over a contradicting reward row while its pool figure still joins', async () => {
    writeLedger(merged(20));
    writeRewardSignals([rewardRow('synthetic-MERGED-alpha-code-0', false, 5)]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ reward_state: 'read', reward_truncated: false, known_outcomes: 20 });
    const p = report.proposals[0];
    // The recorded jobs merge stands: still 20 held merges, still the cap.
    expect(p).toMatchObject({ known_n: 20, proposed_weight: 0.6 });
    expect(p.evidence).toMatchObject({ pool_pct_used_known: 1, pool_pct_used_mean: 5 });
  });

  it('reports reward coverage missing and pool_pct evidence null when the ledger was not read', async () => {
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ reward_state: 'missing', reward_truncated: false });
    expect(report.proposals[0].evidence).toMatchObject({ pool_pct_used_known: 0, pool_pct_used_mean: null });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('reward=missing');
    expect(out).toContain('reward coverage: reward-signals.jsonl missing');
  });
});

describe('launch-cost evidence', () => {
  it('folds the recorded launch probe into per-group evidence with status and metric coverage', async () => {
    writeLedger(merged(20));
    writeLaunchCosts([
      // The producer keys measured/partial rows <job>-<12-hex claim hash>.
      launchCostRow('synthetic-MERGED-alpha-code-0-aaaabbbbcccc', 'measured'),
      launchCostRow('synthetic-MERGED-alpha-code-1-aaaabbbbcccd', 'measured', { peakProcesses: 6, meanCpuPercentOneCore: 20, peakCpuPercentOneCore: 50 }),
      launchCostRow('synthetic-MERGED-alpha-code-2-aaaabbbbccce', 'partial', { peakProcesses: 8, meanCpuPercentOneCore: 30, peakCpuPercentOneCore: 60 }),
      // Unknown probes key the bare job id and record no figures.
      launchCostRow('synthetic-MERGED-alpha-code-3', 'unknown'),
      launchCostRow('synthetic-MERGED-alpha-code-4-aaaabbbbcccf', 'measured', { peakProcesses: 2, meanCpuPercentOneCore: 5, peakCpuPercentOneCore: 10 }),
      // A row for a job outside the jobs window joins nothing.
      launchCostRow('synthetic-elsewhere-aaaabbbbcccg', 'measured'),
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      launch_cost_state: 'read', launch_cost_truncated: false,
      known_outcomes: 20,
    });
    expect(report.proposals).toHaveLength(1);
    expect(report.proposals[0].evidence).toMatchObject({
      // Five jobs carry a recorded probe verdict; three of them measured.
      launch_cost_known: 5, launch_cost_measured: 3,
      // Metric means cover only the rows that recorded figures — the
      // unknown probe contributes its status, never a zeroed reading.
      launch_peak_processes_mean: 5,
      launch_cpu_pct_mean: 16.875,
      launch_cpu_pct_peak_mean: 40,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('launch_cost=read');
    expect(out).toContain('launch_cost=5(measured:3,peak_processes:5,cpu_pct_mean:16.875,cpu_pct_peak:40)');
  });

  it('reports launch-cost coverage missing and evidence nulls when the ledger was not read', async () => {
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ launch_cost_state: 'missing', launch_cost_truncated: false });
    expect(report.proposals[0].evidence).toMatchObject({
      launch_cost_known: 0, launch_cost_measured: 0,
      launch_peak_processes_mean: null, launch_cpu_pct_mean: null, launch_cpu_pct_peak_mean: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('launch_cost=missing');
    expect(out).toContain('launch-cost coverage: launch-cost.jsonl missing');
  });
});

describe('job-cost-model evidence', () => {
  /** An ashlr.job-cost-model/v1 row in the shape growth_exports.py appends (one per finish). */
  const jobCostRow = (job: string, modeledValueUsd: unknown, extra: Record<string, unknown> = {}): object => ({
    schema: 'ashlr.job-cost-model/v1', job, lane: 'alpha', ts: '2026-11-01T00:00:00Z',
    realSpendUsd: null, modeledValueUsd, method: modeledValueUsd === null ? 'none' : 'tokens-x-list-price',
    inputs: {}, source: null, confidence: modeledValueUsd === null ? null : 'medium', reason: null, ...extra,
  });

  it('folds the summed modeled spend per job into per-group evidence as advisory tallies', async () => {
    writeLedger(merged(20));
    writeJobCosts([
      jobCostRow('synthetic-MERGED-alpha-code-0', 1.5),
      jobCostRow('synthetic-MERGED-alpha-code-0', 0.5),
      jobCostRow('synthetic-MERGED-alpha-code-1', 2),
      jobCostRow('synthetic-MERGED-alpha-code-2', 0.125),
      jobCostRow('synthetic-MERGED-alpha-code-3', null, { reason: 'model None has no list price in the table' }),
      jobCostRow('synthetic-MERGED-alpha-code-4', null, { realSpendUsd: 3.5, method: 'real-spend' }),
      jobCostRow('synthetic-elsewhere', 9),
      { ...jobCostRow('synthetic-MERGED-alpha-code-5', 100), schema: 'ashlr.job-cost-model/v2' },
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      job_cost_state: 'read', job_cost_truncated: false,
      known_outcomes: 20, unknown_outcomes: 0,
    });
    const p = report.proposals[0];
    expect(p).toMatchObject({ status: 'proposed', proposed_weight: 0.6, known_n: 20 });
    expect(p.evidence).toMatchObject({
      modeled_cost_known: 3,
      modeled_cost_usd_mean: 1.375,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('job_cost=read');
    expect(out).toContain('modeled_cost_usd=1.375(3)');
  });

  it('reports job-cost coverage missing and modeled evidence nulls when the ledger was not read', async () => {
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ job_cost_state: 'missing', job_cost_truncated: false });
    expect(report.proposals[0].evidence).toMatchObject({
      modeled_cost_known: 0, modeled_cost_usd_mean: null,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('job_cost=missing');
    expect(out).toContain('job-cost coverage: job-cost-model.jsonl missing');
  });
});

describe('launch host-posture evidence', () => {
  /** A jobs.jsonl `launch` receipt row in the shape contrib/mac/dispatchd.py appends. */
  const launchRow = (job: string, extra: Record<string, unknown> = {}): object => ({
    job, lane: 'alpha', event: 'launch', ...extra,
  });

  it('folds the standing launch vitals into per-group evidence with per-signal coverage and severe-leg counts', async () => {
    // dispatchd stamps mem_free_pct/swap_gb on every launch receipt; the
    // outcome fold keeps the newest launch row's bounded readings. The
    // weight report carries the same dispatch environment per
    // (work_class, lane) group so a merge rate resting on launches the
    // fleet's own MEMORY_GUARD lines called severe reads differently
    // than one built on headroom dispatches.
    const job = (i: number): string => `synthetic-MERGED-alpha-code-${i}`;
    const ledger: object[] = [...merged(20)];
    // Headroom launches: free 50..59, swap 1..5.5.
    for (let i = 0; i < 10; i++) {
      ledger.push(launchRow(job(i), { mem_free_pct: 50 + i, swap_gb: 1 + i * 0.5 }));
    }
    // Severe launches: free 20..15 (below lowFreePct 25) and swap 50..55
    // (above swapBackstopGb 48) — both legs crossed.
    for (let i = 0; i < 6; i++) {
      ledger.push(launchRow(job(10 + i), { mem_free_pct: 20 - i, swap_gb: 50 + i }));
    }
    // A swap-only severe launch: mem_free_pct unrecorded, swap 49 over
    // the backstop — joins swap coverage and the pressured count, never
    // the free-mean denominator.
    ledger.push(launchRow(job(16), { swap_gb: 49 }));
    // A launch whose readings came back unmeasured clears the earlier
    // launch's figures — both vitals stay null for this job.
    ledger.push(launchRow(job(17), { mem_free_pct: 80, swap_gb: 10 }));
    ledger.push(launchRow(job(17)));
    writeLedger(ledger);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals).toHaveLength(1);
    expect(report.proposals[0].evidence).toMatchObject({
      // Free coverage is the 16 jobs whose standing launch row recorded
      // mem_free_pct: 10 headroom + 6 severe. Job 16 recorded swap only;
      // jobs 17-19 stayed unrecorded.
      launch_mem_free_known: 16,
      launch_mem_free_pct_mean: 40.625, // (545 + 105) / 16
      // Swap coverage adds job 16's 49: 17 jobs, mean (32.5 + 315 + 49) / 17.
      launch_swap_known: 17,
      launch_swap_gb_mean: 23.323529,
      // The seven severe-leg outcomes: six with both legs crossed plus
      // job 16's swap-only crossing.
      launch_pressured: 7,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('launch_host=free_pct:40.625(16),swap_gb:23.323529(17),pressured:7');
  });

  it('keeps launch host-posture evidence empty when no launch row recorded vitals', async () => {
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report.proposals[0].evidence).toMatchObject({
      launch_mem_free_known: 0, launch_mem_free_pct_mean: null,
      launch_swap_known: 0, launch_swap_gb_mean: null, launch_pressured: 0,
    });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).not.toContain('launch_host=');
  });
});

describe('eval and spend coverage', () => {
  const spendPath = (): string => join(runs, 'metrics', 'api-spend.jsonl');
  const writeSpend = (rows: object[]): void => writeFileSync(spendPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const writeLaneScoresDoc = (doc: object | string): void => {
    const dir = join(root, 'ashlr', 'eval', 'passk');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lane-scores.json'), typeof doc === 'string' ? doc : `${JSON.stringify(doc)}\n`);
  };
  /** An eval.lane-scores.v1 projection in the shape passk.ts publishes. */
  const laneScores = (passPowK: number | null): object => ({
    schema: 'eval.lane-scores.v1', generatedAt: '2026-11-19T00:00:00.000Z', reportId: 'synthetic-report', k: 3, trials: 60,
    lanes: [{ lane: 'alpha', model: 'synthetic-model', tasks: 20, trials: 60, passes: 45, pass1: 0.75, passPowK }],
  });

  it('reports eval_state and spend_state passthrough with spend_truncated on every report', async () => {
    writeLedger(merged(20));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    // No lane-scores projection and no api-spend ledger exist under the
    // temp homes — both read as missing, never as a zeroed measurement.
    // The authority ledger is likewise empty under the temp HOME, so the
    // revert join reports missing rather than a silent zero-evidence read.
    expect(report).toMatchObject({ eval_state: 'missing', spend_state: 'missing', spend_truncated: false, authority_state: 'missing' });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('eval=missing spend=missing');
    expect(out).toContain('eval coverage: lane-scores.json missing');
    expect(out).toContain('spend coverage: api-spend.jsonl missing');
    expect(out).toContain('authority coverage: authority ledger missing');
  });

  it('joins spend-derived cost_usd into group evidence when api-spend.jsonl reads', async () => {
    writeLedger(merged(20));
    writeSpend([
      { ts: '2026-01-02T08:00:00Z', job: 'synthetic-MERGED-alpha-code-0', cost_usd: 1.5 },
      { ts: '2026-01-02T09:00:00Z', job: 'synthetic-MERGED-alpha-code-1', cost_usd: 2.5 },
      // A call naming no job is skipped; one for a job outside the window joins nothing.
      { ts: '2026-01-02T10:00:00Z', model: 'synthetic-model', cost_usd: 9 },
      { ts: '2026-01-02T11:00:00Z', job: 'synthetic-elsewhere', cost_usd: 7 },
    ]);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ spend_state: 'read', spend_truncated: false, known_outcomes: 20 });
    expect(report.proposals[0].evidence).toMatchObject({ cost_known: 2, cost_usd_mean: 2 });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('spend=read');
    expect(out).not.toContain('spend coverage:');
  });

  it('joins the eval passk score into group evidence when lane-scores.json is healthy', async () => {
    writeLedger(merged(20));
    writeLaneScoresDoc(laneScores(0.75));
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ eval_state: 'healthy' });
    expect(report.proposals[0].evidence).toMatchObject({ passk_known: 20, passk_mean: 0.75 });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('eval=healthy');
    expect(out).toContain('passk=0.75(20)');
    expect(out).not.toContain('eval coverage:');
  });

  it('reports a malformed lane-scores projection as degraded with passk evidence empty', async () => {
    writeLedger(merged(20));
    writeLaneScoresDoc('{"schema":"eval.lane-scores.v1","lanes":"not-an-array"}');
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ eval_state: 'degraded' });
    expect(report.proposals[0].evidence).toMatchObject({ passk_known: 0, passk_mean: null });
    const { out } = await run(['--runs-dir', runs]);
    expect(out).toContain('eval=degraded');
    expect(out).toContain('eval coverage: lane-scores.json degraded');
  });
});

describe('missing, unreadable and oversized input', () => {
  it('reports a missing ledger as unavailable, never as an empty measurement', async () => {
    const { code, report } = await runJson();
    expect(code).toBe(1);
    expect(report).toMatchObject({ status: 'unavailable', ledger: { state: 'missing' }, known_outcomes: null, unknown_outcomes: null, unclassified_outcomes: null, proposals: [] });
  });

  it('reports a directory at the ledger path as not-file', async () => {
    mkdirSync(ledgerPath());
    const { code, report } = await runJson();
    expect(code).toBe(1);
    expect(report).toMatchObject({ status: 'unavailable', ledger: { state: 'not-file' }, known_outcomes: null });
  });

  it('refuses a symlinked ledger as unreadable', async () => {
    const target = join(root, 'real.jsonl');
    writeFileSync(target, JSON.stringify(event('synthetic-link', 'alpha', 'code', 'MERGED')) + '\n');
    symlinkSync(target, ledgerPath());
    const { code, report } = await runJson();
    expect(code).toBe(1);
    expect(report).toMatchObject({ status: 'unavailable', ledger: { state: 'unreadable' }, proposals: [] });
  });

  it('reads the retained tail of an oversized ledger and reports truncated coverage', async () => {
    // One oversized pad line fills the bound; the tail window keeps the newest
    // rows, drops the cut line and flags the coverage as partial.
    const pad = 'x'.repeat(ROUTER_OUTCOME_LEDGER_LIMIT);
    writeFileSync(ledgerPath(), `${pad}\n${merged(20).map(r => JSON.stringify(r)).join('\n')}\n`);
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({
      status: 'proposed', truncated: true, known_outcomes: 20,
      ledger: { state: 'read' },
    });
    expect(report.proposals[0]).toMatchObject({ status: 'proposed', proposed_weight: 0.6 });
    const human = await run(['--runs-dir', runs]);
    expect(human.code).toBe(0);
    expect(human.out).toContain('truncated=true');
    expect(human.out).toContain('coverage: retained tail only');
  });

  it('reports an oversized ledger with no retained rows as insufficient evidence, not a refusal', async () => {
    writeFileSync(ledgerPath(), '');
    truncateSync(ledgerPath(), ROUTER_OUTCOME_LEDGER_LIMIT + 1); // sparse; no 16 MiB write
    const { code, report } = await runJson();
    expect(code).toBe(0);
    expect(report).toMatchObject({ status: 'insufficient-evidence', truncated: true, known_outcomes: 0, ledger: { state: 'read' } });
  });
});

describe('CLI arguments', () => {
  it('prints usage for --help and -h with exit 0', async () => {
    for (const flag of ['--help', '-h']) {
      const { code, out } = await run([flag]);
      expect(code).toBe(0);
      expect(out).toBe(FLEET_ROUTER_WEIGHTS_USAGE);
    }
  });

  it('rejects unknown flags, positionals, relative or missing --runs-dir and repeated flags with exit 2', async () => {
    const cases = [
      ['--bogus'], ['extra-positional'], ['--runs-dir', 'relative/runs'], ['--runs-dir'], ['--runs-dir', '--json'],
      ['--json', '--json'], ['--runs-dir', runs, '--runs-dir', runs], ['--apply'], ['--min-samples', '5'],
    ];
    for (const args of cases) {
      const { code, out, err } = await run(args);
      expect(code, args.join(' ')).toBe(2);
      expect(err).toBe(FLEET_ROUTER_WEIGHTS_USAGE);
      if (args.includes('--json')) {
        // --json usage failures answer with the same typed envelope the
        // sibling read reports emit, not prose alone on stderr.
        expect(JSON.parse(out)).toEqual({
          schema: 'router.weight-proposals.v1', readOnly: true,
          error: FLEET_ROUTER_WEIGHTS_USAGE.split('\n')[0],
        });
      } else {
        expect(out).toBe('');
      }
    }
  });
});

describe('fleet dispatch', () => {
  it('is registered in the generated registry and resolves by convention', () => {
    expect(FLEET_SUBCOMMAND_LOADERS).toHaveProperty('router-weights');
    expect(resolveFleetSubcommand('router-weights')).toEqual({
      module: './fleet-router-weights.js', exportName: 'cmdFleetRouterWeights',
    });
  });

  it('answers --help and serves a real read through cmdFleet', async () => {
    const help = await runFleet(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toBe(FLEET_ROUTER_WEIGHTS_USAGE);

    writeLedger(merged(20));
    const { code, out } = await runFleet(['--runs-dir', runs, '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ schema: 'router.weight-proposals.v1', status: 'proposed', known_outcomes: 20 });
  });
});

describe('read-only behavior', () => {
  it('leaves the ledger and runs tree unchanged and creates no weights file', async () => {
    writeLedger([...merged(20), ...unknown(2)]);
    const before = readFileSync(ledgerPath(), 'utf8');
    const treeBefore = listTree(root);
    expect((await runJson()).code).toBe(0);
    expect((await run(['--runs-dir', runs])).code).toBe(0);
    expect(readFileSync(ledgerPath(), 'utf8')).toBe(before);
    expect(listTree(root)).toEqual(treeBefore);
    expect(listTree(root).filter(p => p.endsWith('weights.json'))).toEqual([]);
  });

  it('never echoes raw ledger rows or job identifiers', async () => {
    writeLedger([{ ...event('synthetic-sentinel-job-7c1e', 'alpha', 'code', 'MERGED'), note: 'SENTINEL-RAW-ROW-9d2b' }]);
    const json = await run(['--runs-dir', runs, '--json']);
    const text = await run(['--runs-dir', runs]);
    for (const output of [json.out, text.out]) {
      expect(output).not.toContain('SENTINEL-RAW-ROW-9d2b');
      expect(output).not.toContain('synthetic-sentinel-job-7c1e');
    }
  });
});
