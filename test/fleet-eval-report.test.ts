import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildFleetEvalReport,
  foldJobsLedger,
  formatFleetEvalReport,
  parseGhPullRequests,
  type EvalObservationRow,
  type FleetEvalReport,
} from '../src/core/fleet/eval-report.js';
import { cmdFleetEvalReport } from '../src/cli/fleet-eval-report.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import type { PostMergeObservationReadResult } from '../src/core/fleet/post-merge-observations.js';
import type {
  CommunitySeatOutcome,
  OutsidePrCommunitySeatsRead,
} from '../src/core/router/community-seats.js';
import { wilsonInterval } from '../src/core/eval/router-eval.js';

const NOW = Date.parse('2026-11-07T12:00:00Z');
const FIXTURES = join(__dirname, 'fixtures', 'fleet-eval-report');
const jobsFixture = () => readFile(join(FIXTURES, 'jobs.jsonl'), 'utf8');
const prsFixture = () => readFile(join(FIXTURES, 'prs.json'), 'utf8');
const marketFixture = () => readFile(join(FIXTURES, 'work-market.jsonl'), 'utf8');

const observations = (rows: EvalObservationRow[]): NonNullable<Parameters<typeof buildFleetEvalReport>[0]['observations']> =>
  ({ sourceState: 'healthy', rows });

const SEAT: CommunitySeatOutcome = {
  agent: 'cursor', model: null, model_known: 1, repos: 2, prs: 2, reverted: 1, kept: 1, unknown: 0,
  durability: { resolved: 2, rate: 0.5, ci95: wilsonInterval(1, 2) },
  closed: 1, closed_model_known: 1, closed_ttc_known: 1, closed_ttc_minutes_mean: 45,
  closed_reviews_known: 1, closed_reviewed: 1, closed_unreviewed: 0,
  closed_approved: 0, closed_changes_requested: 1, closed_review_required: 0,
  closed_ci_known: 1, closed_ci_passed: 0, closed_ci_failed: 1, closed_ci_pending: 0, closed_ci_none: 0,
  closed_diff_known: 1, closed_diff_lines_mean: 40, closed_diff_files_mean: 3,
  ttm_known: 2, ttm_minutes_mean: 30.5,
  reviews_known: 1, reviewed: 1, unreviewed: 0, approved: 1, changes_requested: 0, review_required: 0,
  ci_known: 2, ci_passed: 1, ci_failed: 1, ci_pending: 0, ci_none: 0,
  diff_known: 2, diff_lines_mean: 100.5, diff_files_mean: 3,
};

const seatsRead = (over: Partial<OutsidePrCommunitySeatsRead> = {}): OutsidePrCommunitySeatsRead => ({
  state: 'read',
  path: '/runs/metrics/outside-pr-outcomes.jsonl',
  truncated: false,
  ignored_rows: 0,
  window_days: 7,
  since: '2026-10-31T12:00:00.000Z',
  seats: [SEAT],
  areas: {
    cells: [{ area: 'src/core', agents: 1, prs: 2, kept: 1, reverted: 1, unknown: 0, closed: 1 }],
    unknown: 1, empty: 0,
  },
  coverage: { scan_at: '2026-11-06T01:00:00.000Z', source_state: 'healthy', revert_ledger: 'read', degraded_repos: [] },
  ...over,
});

const OBS: EvalObservationRow[] = [
  // Loses to the deterministic gh revert of PR #100 (reverted > followed-up).
  { mergeCommit: 'aa10000000000000000000000000000000000001', outcome: 'followed-up', confidence: 'deterministic' },
  { mergeCommit: 'cc30000000000000000000000000000000000003', outcome: 'regressed', confidence: 'heuristic' },
  { mergeCommit: 'ee50000000000000000000000000000000000005', outcome: 'reverted', confidence: 'deterministic' },
];

const build = async (over: Partial<Parameters<typeof buildFleetEvalReport>[0]> = {}): Promise<FleetEvalReport> =>
  buildFleetEvalReport({
    jobsText: await jobsFixture(),
    prsTexts: [await prsFixture()],
    observations: observations(OBS),
    nowMs: NOW,
    ...over,
  });

const pr = (report: FleetEvalReport, url: string) =>
  report.pullRequests.find((p) => p.url.endsWith(url));
const lane = (report: FleetEvalReport, name: string) => report.byLane.find((g) => g.name === name);
const tier = (report: FleetEvalReport, name: string) => report.byTier.find((g) => g.name === name);
const repo = (report: FleetEvalReport, name: string) => report.byRepo.find((g) => g.name === name);
const author = (report: FleetEvalReport, name: string) => report.byAuthor.find((g) => g.name === name);
const model = (report: FleetEvalReport, name: string) => report.byModel.find((g) => g.name === name);
const workClass = (report: FleetEvalReport, name: string) => report.byWorkClass.find((g) => g.name === name);
const area = (report: FleetEvalReport, name: string) => report.byArea.find((g) => g.name === name);

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('foldJobsLedger', () => {
  it('folds dispatchd rows into jobs, url-keyed outcomes and attributed activity', async () => {
    const since = NOW - 7 * 86_400_000;
    const fold = foldJobsLedger(await jobsFixture(), since, NOW);
    expect(fold.counts).toMatchObject({ rows: 25, events: 24, ignored: 1 });
    expect(fold.jobByUrl.get('https://github.com/ashlrai/phantom/pull/101')).toBe('RQ-B');
    expect(fold.outcomes.get('https://github.com/ashlrai/phantom/pull/103')).toMatchObject({ state: 'MERGED', ttmS: null });
    // prUrl-only outcome rows still join through the publish row's url→job map.
    expect(fold.outcomes.get('https://github.com/ashlrai/phantom/pull/103')?.jobId).toBe('RQ-E');
    const finished = fold.activity.filter((a) => a.kind === 'finish');
    expect(finished).toHaveLength(3);
    expect(finished.filter((a) => a.failed)).toHaveLength(1);
    expect(finished.filter((a) => a.empty)).toHaveLength(1);
    // Publish rows borrow the producing job's route when fields are missing.
    expect(fold.activity.filter((a) => a.kind === 'publish' && a.lane === 'devin')).toHaveLength(3);
    // ...and the same route supplies the recorded model (RQ-A swe-2, RQ-B gpt-x).
    expect(fold.activity.filter((a) => a.kind === 'publish' && a.model === 'swe-2')).toHaveLength(1);
    expect(fold.activity.filter((a) => a.kind === 'publish' && a.model === 'gpt-x')).toHaveLength(1);
    // Out-of-window launch (RQ-OLD) is not an activity event.
    expect(fold.activity.filter((a) => a.kind === 'launch')).toHaveLength(6);
  });

  it('attributes activity to the producing job\'s recorded model like lane and tier', () => {
    const job = 'RQ-MODEL';
    const text = [
      { event: 'finish', job, ts: '2026-11-05T00:00:00Z' },
      { event: 'publish', job, ts: '2026-11-05T02:00:00Z' },
      { event: 'launch', job, lane: 'devin', tier: 'work', model: 'swe-2', ts: '2026-11-05T01:00:00Z' },
      { event: 'finish', job, model: 'explicit-model', ts: '2026-11-05T03:00:00Z' },
    ].map((row) => JSON.stringify(row)).join('\n');

    const fold = foldJobsLedger(text, NOW - 7 * 86_400_000, NOW);
    expect(fold.activity.find((a) => a.kind === 'launch')).toMatchObject({ model: 'swe-2' });
    expect(fold.activity.filter((a) => a.kind !== 'launch')).toMatchObject([
      { kind: 'finish', model: null },
      { kind: 'publish', model: 'swe-2' },
      { kind: 'finish', model: 'explicit-model' },
    ]);
  });

  it('attributes activity to routes known at its timestamp, regardless of ledger order', () => {
    const job = 'RQ-RETRY';
    const text = [
      { event: 'finish', job, ts: '2026-11-05T00:00:00Z' },
      { event: 'finish', job, lane: 'explicit', ts: '2026-11-05T03:00:00Z' },
      { event: 'launch', job, lane: 'retry', tier: 'frontier', ts: '2026-11-05T03:00:00Z' },
      { event: 'publish', job, ts: '2026-11-05T02:00:00Z' },
      { event: 'launch', job, lane: 'first', tier: 'work', ts: '2026-11-05T01:00:00Z' },
    ].map((row) => JSON.stringify(row)).join('\n');

    const fold = foldJobsLedger(text, NOW - 7 * 86_400_000, NOW);
    expect(fold.activity.filter((event) => event.kind !== 'launch')).toMatchObject([
      { kind: 'finish', lane: null, tier: null },
      { kind: 'finish', lane: 'explicit', tier: 'frontier' },
      { kind: 'publish', lane: 'first', tier: 'work' },
    ]);
  });

  it('reads alias timestamp fields and prefers mergedAt on terminal rows', () => {
    const since = NOW - 7 * 86_400_000;
    const text = [
      JSON.stringify({ event: 'launch', job: 'RQ-T1', lane: 'devin', tier: 'work', recordedAt: '2026-11-05T00:00:00Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-T1', lane: 'devin', exit_code: 0, updatedAt: '2026-11-05T01:00:00Z' }),
      JSON.stringify({ event: 'publish', job: 'RQ-T1', url: 'https://github.com/ashlrai/phantom/pull/200', time: '2026-11-05T01:10:00Z' }),
      // MERGED prefers mergedAt: the row stamp sits outside the window, the merge inside.
      JSON.stringify({ event: 'outcome', job: 'RQ-T1', url: 'https://github.com/ashlrai/phantom/pull/200', state: 'MERGED', ts: '2026-10-20T00:00:00Z', mergedAt: '2026-11-05T10:00:00Z' }),
    ].join('\n');
    const fold = foldJobsLedger(text, since, NOW);
    expect(fold.activity.filter((a) => a.kind === 'launch')).toHaveLength(1);
    expect(fold.activity.filter((a) => a.kind === 'finish')).toHaveLength(1);
    expect(fold.activity.filter((a) => a.kind === 'publish')).toHaveLength(1);
    expect(fold.activity.filter((a) => a.kind === 'merged')).toHaveLength(1);
    expect(fold.outcomes.get('https://github.com/ashlrai/phantom/pull/200')).toMatchObject({ state: 'MERGED' });
  });

  it('folds batch_claim area labels onto members and propagates them to the session fold', () => {
    const since = NOW - 7 * 86_400_000;
    const text = [
      { event: 'batch_claim', job: 'RQ-M1', batch: 'RQ-BATCH-A', repo: 'phantom', lane: 'devin', tier: 'work', area: 'src/core', model: 'swe-2', ts: '2026-11-05T00:00:00Z' },
      { event: 'batch_claim', job: 'RQ-M2', batch: 'RQ-BATCH-A', repo: 'phantom', lane: 'devin', tier: 'work', area: 'src/core', model: 'swe-2', ts: '2026-11-05T00:00:01Z' },
      // A malformed label is not area evidence: the member records null.
      { event: 'batch_claim', job: 'RQ-M3', batch: 'RQ-BATCH-B', repo: 'phantom', lane: 'devin', tier: 'work', area: 'not a label!', ts: '2026-11-05T01:00:00Z' },
      { event: 'claim', job: 'RQ-BATCH-A', repo: 'phantom', lane: 'devin', tier: 'work', ts: '2026-11-05T00:02:00Z' },
      { event: 'launch', job: 'RQ-BATCH-A', lane: 'devin', tier: 'work', model: 'swe-2', ts: '2026-11-05T00:03:00Z' },
      { event: 'finish', job: 'RQ-BATCH-A', lane: 'devin', exit_code: 0, ts: '2026-11-05T03:00:00Z' },
      { event: 'publish', job: 'RQ-BATCH-A', url: 'https://github.com/ashlrai/phantom/pull/600', ts: '2026-11-05T03:10:00Z' },
      { event: 'outcome', job: 'RQ-BATCH-A', url: 'https://github.com/ashlrai/phantom/pull/600', state: 'MERGED', mergedAt: '2026-11-04T10:00:00Z', ts: '2026-11-04T10:00:00Z' },
      // A later solo claim supersedes the member's batch claim: no area.
      { event: 'batch_claim', job: 'RQ-M4', batch: 'RQ-BATCH-C', repo: 'phantom', lane: 'devin', tier: 'work', area: 'docs', ts: '2026-11-05T02:00:00Z' },
      { event: 'claim', job: 'RQ-M4', repo: 'phantom', lane: 'devin', tier: 'work', ts: '2026-11-05T02:30:00Z' },
    ].map((row) => JSON.stringify(row)).join('\n');

    const fold = foldJobsLedger(text, since, NOW);
    expect(fold.counts.events).toBe(10);
    expect(fold.jobs.get('RQ-M1')?.area).toBe('src/core');
    expect(fold.jobs.get('RQ-M2')?.area).toBe('src/core');
    // The session id carries no area of its own; its members' label lands on it.
    expect(fold.jobs.get('RQ-BATCH-A')?.area).toBe('src/core');
    // A malformed label and an empty batch id record nothing to propagate.
    expect(fold.jobs.get('RQ-M3')?.area).toBeNull();
    expect(fold.jobs.get('RQ-BATCH-B')?.area).toBeUndefined();
    // Solo work keeps no label: the standing claim cleared the batch one.
    expect(fold.jobs.get('RQ-M4')?.area).toBeNull();
    // Activity events resolve the producing job's standing label — the
    // session-keyed launch/finish/publish all read the propagated area.
    expect(fold.activity.filter((a) => a.kind !== 'merged')).toMatchObject([
      { kind: 'launch', jobId: 'RQ-BATCH-A', area: 'src/core' },
      { kind: 'finish', jobId: 'RQ-BATCH-A', area: 'src/core' },
      { kind: 'publish', jobId: 'RQ-BATCH-A', area: 'src/core' },
    ]);
    expect(fold.activity.find((a) => a.kind === 'merged')).toMatchObject({ jobId: 'RQ-BATCH-A', area: 'src/core' });
    // The url→job join lands member merges on the session fold's label.
    expect(fold.jobByUrl.get('https://github.com/ashlrai/phantom/pull/600')).toBe('RQ-BATCH-A');
  });
});

describe('parseGhPullRequests', () => {
  it('parses array exports, JSONL and the search-API repository shape', async () => {
    const { rows, ignored } = parseGhPullRequests(await prsFixture());
    expect(ignored).toBe(0);
    expect(rows).toHaveLength(8);
    const p100 = rows.find((r) => r.number === 100)!;
    expect(p100.mergeCommit).toBe('aa10000000000000000000000000000000000001');
    expect(p100.checks).toBeNull();
    // gh's { login } object and bare-string author shapes both parse;
    // #106 carries no author and stays null, never guessed.
    expect(p100.authorLogin).toBe('ashlr-fleet[bot]');
    expect(rows.find((r) => r.number === 105)!.authorLogin).toBe('community-dev');
    expect(rows.find((r) => r.number === 106)!.authorLogin).toBeNull();
    const p103 = rows.find((r) => r.number === 103)!;
    expect(p103.checks).toBeNull();
    // JSONL plus repository.nameWithOwner fallback; an off-grammar author
    // is skipped, never recorded raw. Recorded case is kept on the row.
    const jsonl = [
      JSON.stringify({ number: 7, title: 'x', state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z', repository: { nameWithOwner: 'ashlrai/phantom' }, author: { login: 'Ok-Login' } }),
      JSON.stringify({ number: 8, title: 'y', state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z', repository: { nameWithOwner: 'ashlrai/phantom' }, author: { login: 'has space' } }),
      'garbage{',
    ].join('\n');
    const parsed = parseGhPullRequests(jsonl);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]!.key).toBe('https://github.com/ashlrai/phantom/pull/7');
    expect(parsed.rows[0]!.authorLogin).toBe('Ok-Login');
    expect(parsed.rows[1]!.authorLogin).toBeNull();
    expect(parsed.ignored).toBe(1);
    expect(parseGhPullRequests('')).toEqual({ rows: [], ignored: 0 });
  });
});

describe('buildFleetEvalReport', () => {
  it('classifies every merged PR with the worst evidence across channels', async () => {
    const report = await build();
    expect(pr(report, '/pull/100')).toMatchObject({
      jobId: 'RQ-A', lane: 'devin', tier: 'work', model: 'swe-2',
      durability: 'reverted', durabilityBasis: 'gh-revert', durabilityConfidence: 'deterministic',
      ttm_s: 36000, ttmSource: 'ledger', checkState: 'unknown',
    });
    expect(pr(report, '/pull/101')).toMatchObject({
      jobId: 'RQ-B', lane: 'codex', tier: 'fast',
      durability: 'followed-up', durabilityBasis: 'gh-follow-up', durabilityConfidence: 'heuristic',
      checkState: 'unknown', failedChecks: null, jobFinishFailed: true,
    });
    expect(pr(report, '/pull/103')).toMatchObject({
      jobId: 'RQ-E', lane: 'claude-api', durability: 'regressed',
      durabilityBasis: 'observation-ledger', ttm_s: 28800, ttmSource: 'derived',
    });
    expect(pr(report, '/pull/104')).toMatchObject({ jobId: null, durability: 'stable' });
    expect(pr(report, '/pull/105')).toMatchObject({ durability: 'reverted', durabilityBasis: 'observation-ledger' });
    expect(pr(report, '/pull/106')).toMatchObject({ jobId: null, durability: 'stable' });
    expect(pr(report, '/pull/50')).toMatchObject({ jobId: 'RQ-C', durability: 'pending' });
    expect(pr(report, '/pull/9')).toMatchObject({ jobId: 'RQ-F', lane: 'stack', durability: 'unobserved' });
    // Author attribution rides the gh export: fleet app, community agent
    // and human contributor logins; a ledger-only merge and an export row
    // without author stay null — unknown, never inferred.
    expect(pr(report, '/pull/100')!.authorLogin).toBe('ashlr-fleet[bot]');
    expect(pr(report, '/pull/104')!.authorLogin).toBe('outside-agent[bot]');
    expect(pr(report, '/pull/105')!.authorLogin).toBe('community-dev');
    expect(pr(report, '/pull/106')!.authorLogin).toBeNull();
    expect(pr(report, '/pull/9')!.authorLogin).toBeNull();
    // Outside the window: PR #90 merged 2026-10-05 never enters the cohort.
    expect(report.pullRequests.some((p) => p.url.endsWith('/pull/90'))).toBe(false);
  });

  it('rolls merges, fleetIQ and per-lane/tier/repo groups up honestly', async () => {
    const report = await build();
    expect(report.schema).toBe('fleet.eval-report.v1');
    expect(report.merges).toMatchObject({
      total: 8, attributed: 5, unattributed: 3,
      stable: 2, reverted: 2, regressed: 1, followedUp: 1, pending: 1, unobserved: 1,
      resolved: 6, fleetIQ: 33.3,
    });
    expect(report.jobs).toMatchObject({
      launched: 6, finished: 3, failedFinishes: 1, emptyFinishes: 1,
      published: 6, merged: 5, closed: 1,
    });
    expect(lane(report, 'devin')).toMatchObject({ launched: 3, finished: 2, emptyFinishes: 1, published: 3, closed: 1, merged: 2, reverted: 1, pending: 1 });
    expect(lane(report, 'devin')!.durability.resolved).toBe(1);
    expect(lane(report, 'codex')).toMatchObject({ launched: 1, failedFinishes: 1, merged: 1, followedUp: 1 });
    expect(lane(report, 'claude-api')).toMatchObject({ merged: 1, regressed: 1 });
    expect(lane(report, 'stack')).toMatchObject({ merged: 1, unobserved: 1, revertRate: null, followUpRate: null });
    expect(tier(report, 'work')).toMatchObject({ launched: 4, merged: 4, reverted: 1, regressed: 1, pending: 1, unobserved: 1, revertRate: 0.5, followUpRate: 0.5 });
    expect(tier(report, 'mid')).toMatchObject({ launched: 1, closed: 1, merged: 0 });
    expect(repo(report, 'ashlrai/phantom')).toMatchObject({ merged: 6, stable: 2, reverted: 2, regressed: 1, followedUp: 1 });
    expect(repo(report, 'ashlrai/phantom')!.durability.rate).toBeCloseTo(2 / 6);
    // Model rollup: only RQ-A (swe-2) and RQ-B (gpt-x) recorded a model on
    // their launch rows; the rest of the attributed cohort is 'unattributed'.
    expect(report.byModel.map((g) => g.name)).toEqual(['gpt-x', 'swe-2', 'unattributed']);
    expect(model(report, 'swe-2')).toMatchObject({ launched: 1, finished: 1, published: 1, merged: 1, reverted: 1 });
    expect(model(report, 'gpt-x')).toMatchObject({ launched: 1, finished: 1, failedFinishes: 1, published: 1, merged: 1, followedUp: 1 });
    expect(model(report, 'unattributed')).toMatchObject({
      launched: 4, finished: 1, emptyFinishes: 1, published: 4, closed: 1,
      merged: 3, pending: 1, regressed: 1, unobserved: 1,
    });
    expect(report.ranked.filter((r) => r.kind === 'model').map((r) => r.name).sort()).toEqual(['gpt-x', 'swe-2', 'unattributed']);
    const text = formatFleetEvalReport(report);
    expect(text).toContain('By model:');
    expect(text).toContain('swe-2: 1 merged');
    // The by-author cohort covers every merge — fleet app, community agent,
    // human contributor and unrecorded authors alike — while activity
    // counters stay zero because the jobs ledger records no author.
    expect(author(report, 'ashlr-fleet[bot]')).toMatchObject({
      launched: 0, merged: 4, stable: 0, reverted: 1, regressed: 1, followedUp: 1, pending: 1,
    });
    expect(author(report, 'ashlr-fleet[bot]')!.durability).toMatchObject({ resolved: 3, rate: 0 });
    expect(author(report, 'outside-agent[bot]')).toMatchObject({ merged: 1, stable: 1, launched: 0 });
    expect(author(report, 'outside-agent[bot]')!.durability.rate).toBe(1);
    expect(author(report, 'community-dev')).toMatchObject({ merged: 1, reverted: 1, launched: 0 });
    expect(author(report, 'community-dev')!.durability.rate).toBe(0);
    // #106's export row carried no author and ledger-only #9 has no gh row:
    // both group under 'unknown', never under a guessed identity.
    expect(author(report, 'unknown')).toMatchObject({ merged: 2, stable: 1, unobserved: 1, launched: 0 });
    expect(author(report, 'unknown')!.durability.rate).toBe(1);
    expect(text).toContain('By author:');
    expect(text).toContain('outside-agent[bot]: 1 merged');
    // Wilson lower bound ranks the durable 1/1 community agent first.
    // The 2/6 repo still outranks every 0/1 lane.
    expect(report.ranked[0]).toMatchObject({ kind: 'author', name: 'outside-agent[bot]', resolved: 1 });
    expect(report.ranked.find((r) => r.kind === 'repo')).toMatchObject({ name: 'ashlrai/phantom', resolved: 6 });
    const repoRank = report.ranked.findIndex((r) => r.kind === 'repo' && r.name === 'ashlrai/phantom');
    const zeroLane = report.ranked.findIndex((r) => r.kind === 'lane' && r.resolved === 1 && r.durabilityRate === 0);
    expect(repoRank).toBeGreaterThanOrEqual(0);
    expect(zeroLane).toBeGreaterThan(repoRank);
  });

  it('folds author logins case-insensitively and leaves off-grammar authors unknown', async () => {
    const report = await build({
      jobsText: null,
      prsTexts: [JSON.stringify([
        { url: 'https://github.com/ashlrai/phantom/pull/1', number: 1, state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z', author: { login: 'Community-Dev' } },
        { url: 'https://github.com/ashlrai/phantom/pull/2', number: 2, state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z', author: 'community-dev' },
        { url: 'https://github.com/ashlrai/phantom/pull/3', number: 3, state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z', author: null },
        { url: 'https://github.com/ashlrai/phantom/pull/4', number: 4, state: 'MERGED', mergedAt: '2026-11-01T00:00:00Z', author: { login: 'not a login' } },
      ])],
      observations: null,
    });
    expect(pr(report, '/pull/1')!.authorLogin).toBe('Community-Dev');
    expect(pr(report, '/pull/2')!.authorLogin).toBe('community-dev');
    expect(pr(report, '/pull/3')!.authorLogin).toBeNull();
    expect(pr(report, '/pull/4')!.authorLogin).toBeNull();
    expect(author(report, 'community-dev')).toMatchObject({ merged: 2, launched: 0 });
    expect(author(report, 'unknown')).toMatchObject({ merged: 2, launched: 0 });
    expect(report.byAuthor.map((g) => g.name)).toEqual(['community-dev', 'unknown']);
  });

  it('reports ledger ttm, derived merge lead and raw CI correlation', async () => {
    const report = await build();
    expect(report.timeToMerge).toMatchObject({ measured: 2, median_s: 20000, p90_s: 36000 });
    expect(report.mergeLead.measured).toBe(5);
    expect(report.mergeLead.median_s).toBe(36000);
    expect(report.ci).toMatchObject({
      measured: 0, unknown: 8, clean: { merged: 0 }, failedChecks: { merged: 0 },
      jobFinishFailed: { merged: 1, adverse: 1 }, direction: 'insufficient-data',
    });
  });

  it('requires dated routing and finish evidence by merge time', async () => {
    const url = 'https://github.com/ashlrai/phantom/pull/300';
    const job = 'RQ-T1';
    const mergedAt = '2026-11-05T10:00:00Z';
    const rows = [
      { event: 'launch', job, lane: 'undated', tier: 'fast' },
      { event: 'finish', job, exit_code: 1 },
      { event: 'outcome', job, url, state: 'MERGED', mergedAt },
      { event: 'launch', job, lane: 'later', tier: 'frontier', ts: '2026-11-05T11:00:00Z' },
      { event: 'finish', job, exit_code: 1, ts: '2026-11-05T12:00:00Z' },
    ];
    const reportFor = (events: object[]) => build({
      jobsText: events.map((row) => JSON.stringify(row)).join('\n'), prsTexts: [],
    });
    const unknown = await reportFor(rows);
    expect(pr(unknown, '/pull/300')).toMatchObject({
      jobId: job, lane: null, tier: null, jobFinishFailed: null, ttm_s: null,
    });
    expect(lane(unknown, 'unattributed')?.merged).toBe(1);
    expect(unknown.ci.jobFinishFailed.merged).toBe(0);

    const observed = await reportFor([
      ...rows,
      { event: 'launch', job, lane: 'observed', tier: 'work', ts: '2026-11-05T09:00:00Z' },
      { event: 'finish', job, exit_code: 0, ts: mergedAt },
    ]);
    expect(pr(observed, '/pull/300')).toMatchObject({
      lane: 'observed', tier: 'work', jobFinishFailed: false, ttm_s: 3600,
    });
    expect(lane(observed, 'observed')?.merged).toBe(1);
  });

  it('uses only resolved outcomes in required-check adverse rates and comparisons', async () => {
    const rows = JSON.parse(await prsFixture());
    const head = 'a'.repeat(40);
    const withChecks = (includeRevert: boolean) => JSON.stringify(rows.map((row: {
      number: number; mergedAt?: string;
    }) => {
      if (row.number !== 50 && row.number !== 104 && !(includeRevert && row.number === 100)) return row;
      return {
        ...row,
        headRefOid: head,
        requiredChecks: ['gate'],
        statusCheckRollup: [{
          name: 'gate', status: 'COMPLETED', headSha: head,
          conclusion: row.number === 104 ? 'FAILURE' : 'SUCCESS',
          completedAt: row.mergedAt,
        }],
      };
    }));
    const observed = await build({ prsTexts: [withChecks(true)] });
    expect(observed.ci).toMatchObject({
      measured: 3,
      clean: { merged: 2, resolved: 1, adverse: 1, adverseRate: 1 },
      failedChecks: { merged: 1, resolved: 1, adverse: 0, adverseRate: 0 },
      direction: 'clean-more-adverse',
    });
    expect(formatFleetEvalReport(observed)).toContain('clean 100.0% adverse (1/2 resolved)');

    const pending = await build({ prsTexts: [withChecks(false)] });
    expect(pending.ci).toMatchObject({
      measured: 2,
      clean: { merged: 1, resolved: 0, adverseRate: null },
      direction: 'insufficient-data',
    });
  });

  it('counts only required head-bound checks observed by merge time', () => {
    const head = 'a'.repeat(40);
    const check = (name: string, conclusion: string, extra = {}) => ({
      name, conclusion, status: 'COMPLETED', headSha: head,
      completedAt: '2026-11-01T09:00:00Z', ...extra,
    });
    const base = { url: 'https://github.com/ashlrai/phantom/pull/300', state: 'MERGED',
      mergedAt: '2026-11-01T10:00:00Z', headRefOid: head, requiredChecks: ['gate'] };
    const parse = (row: object) => parseGhPullRequests(JSON.stringify(row)).rows[0]!.checks;
    expect(parse({ ...base, statusCheckRollup: [check('gate', 'SUCCESS'), check('optional', 'FAILURE')] }))
      .toMatchObject({ total: 1, failed: 0 });
    expect(parse({ ...base, statusCheckRollup: [check('gate', 'FAILURE')] })).toMatchObject({ failed: 1 });
    expect(parse({ ...base, statusCheckRollup: [check('gate', 'STALE')] })).toMatchObject({ pending: 1, failed: 0 });
    expect(parse({ ...base, statusCheckRollup: [check('gate', 'FAILURE', { headSha: 'b'.repeat(40) })] })).toBeNull();
    expect(parse({ ...base, statusCheckRollup: [check('gate', 'FAILURE', { completedAt: '2026-11-01T11:00:00Z' })] })).toBeNull();
    expect(parse({ ...base, statusCheckRollup: [check('gate', 'FAILURE'), check('gate', 'SUCCESS')] })).toBeNull();
    expect(parse({ ...base, requiredChecks: undefined, statusCheckRollup: [check('gate', 'FAILURE')] })).toBeNull();
    expect(parse({ ...base, state: 'OPEN', mergedAt: null, statusCheckRollup: [check('gate', 'FAILURE')] }))
      .toMatchObject({ failed: 1 });
    expect(parse({ ...base, state: 'OPEN', mergedAt: null, statusCheckRollup: [check('optional', 'FAILURE')] })).toBeNull();
  });

  it('keeps merges unobserved without a covering evidence channel', async () => {
    const noGh = await build({ prsTexts: [] });
    expect(noGh.sources.pullRequests.state).toBe('absent');
    // With no gh channel the ledger alone classifies: #101 and #9 stay
    // unobserved (window elapsed, nothing covering them) and are never
    // credited; #100 keeps its ledger follow-up, #103 its regression.
    expect(pr(noGh, '/pull/101')!.durability).toBe('unobserved');
    expect(pr(noGh, '/pull/9')!.durability).toBe('unobserved');
    expect(pr(noGh, '/pull/100')!.durability).toBe('followed-up');
    expect(noGh.merges.unobserved).toBe(2);
    expect(noGh.ci.jobFinishFailed).toEqual({ merged: 1, resolved: 0, adverse: 0, adverseRate: null });
    const noObs = await build({ observations: null });
    expect(noObs.sources.observations.state).toBe('disabled');
    // Without the ledger, PR #103 is stable (window elapsed, gh row present).
    expect(pr(noObs, '/pull/103')).toMatchObject({ durability: 'stable' });
    // And PR #105 falls back to gh evidence: no adverse row → stable.
    expect(pr(noObs, '/pull/105')).toMatchObject({ durability: 'stable' });
  });

  it('honours --days/--until windowing and a missing jobs ledger', async () => {
    const report = await build({ windowDays: 1, untilMs: Date.parse('2026-11-07T00:00:00Z') });
    expect(report.window.days).toBe(1);
    // Only the 2026-11-06 merge survives [11-06, 11-07).
    expect(report.merges.total).toBe(1);
    expect(pr(report, '/pull/50')).toMatchObject({ durability: 'pending' });
    const ghOnly = await build({ jobsText: null });
    expect(ghOnly.sources.jobs.state).toBe('missing');
    expect(ghOnly.merges.total).toBe(7);
    expect(ghOnly.merges.unattributed).toBe(7);
    expect(ghOnly.jobs.launched).toBe(0);
  });

  it('marks a malformed gh export degraded without dropping parsed rows', async () => {
    const report = await build({ prsTexts: [await prsFixture(), '{broken'] });
    expect(report.sources.pullRequests).toMatchObject({ files: 2, rows: 8, ignored: 1, state: 'degraded' });
  });

  it('carries a bounded jobs tail through sources.jobs.truncated', async () => {
    const clean = `${JSON.stringify({
      state: 'MERGED', mergedAt: '2026-11-06T00:00:00Z',
      url: 'https://github.com/ashlrai/phantom/pull/900', job: 'RQ-TAIL',
    })}\n`;
    const report = await build({ jobsText: { text: clean, truncated: true }, prsTexts: [] });
    expect(report.sources.jobs).toMatchObject({ state: 'healthy', truncated: true, rows: 1 });
    expect(report.merges.total).toBe(1);
    expect(report.merges.attributed).toBe(1);
    expect(formatFleetEvalReport(report)).toContain('jobs healthy (truncated)');
    // A bare string stays a complete, untruncated read.
    const full = await build({ jobsText: clean, prsTexts: [] });
    expect(full.sources.jobs.truncated).toBe(false);
    expect(formatFleetEvalReport(full)).not.toContain('(truncated)');
  });

  it('reports community-seat tallies as advisory context, never cohort evidence', async () => {
    const seats = seatsRead({ truncated: true, ignored_rows: 2 });
    const report = await build({ communitySeats: seats });
    expect(report.sources.communitySeats).toEqual({ state: 'read', truncated: true, ignored: 2 });
    expect(report.communitySeats).toEqual({
      windowDays: 7, since: seats.since, seats: seats.seats, areas: seats.areas, coverage: seats.coverage,
    });
    // Outside merges never enter the merged cohort, groups or rankings.
    expect(report.merges.total).toBe(8);
    expect(report.merges.unattributed).toBe(3);
    expect(report.pullRequests).toHaveLength(8);
    expect(report.ranked.every((r) => r.name !== 'cursor')).toBe(true);
  });

  it('marks communitySeats unreported without a read and null on degraded states', async () => {
    const bare = await build();
    expect(bare.sources.communitySeats).toEqual({ state: 'unreported', truncated: false, ignored: null });
    expect(bare.communitySeats).toBeNull();
    const missing = await build({
      communitySeats: seatsRead({ state: 'missing', ignored_rows: null, seats: [], coverage: null }),
    });
    expect(missing.sources.communitySeats.state).toBe('missing');
    expect(missing.communitySeats).toBeNull();
    const unreadable = await build({ communitySeats: seatsRead({ state: 'unreadable' }) });
    expect(unreadable.sources.communitySeats.state).toBe('unreadable');
    expect(unreadable.communitySeats).toBeNull();
    // A 'read' journal with no in-window outside merges is a real empty section.
    const empty = await build({ communitySeats: seatsRead({ seats: [], coverage: null }) });
    expect(empty.communitySeats).toMatchObject({ seats: [], coverage: null });
  });

  it('rolls post-merge durability up by the market-recorded work_class', async () => {
    const report = await build({ marketText: await marketFixture() });
    expect(report.sources.market).toEqual({ state: 'healthy', truncated: false, classifiedJobs: 6 });
    // Per-PR class joins through the producing job's newest in-bound
    // route_decision; gh-only merges and the classless RQ-F stay null.
    expect(pr(report, '/pull/100')).toMatchObject({ jobId: 'RQ-A', workClass: 'judgment' });
    expect(pr(report, '/pull/101')).toMatchObject({ jobId: 'RQ-B', workClass: 'judgment' });
    expect(pr(report, '/pull/50')).toMatchObject({ jobId: 'RQ-C', workClass: 'bulk' });
    expect(pr(report, '/pull/103')).toMatchObject({ jobId: 'RQ-E', workClass: 'bulk' });
    expect(pr(report, '/pull/9')).toMatchObject({ jobId: 'RQ-F', workClass: null });
    expect(pr(report, '/pull/104')).toMatchObject({ jobId: null, workClass: null });
    // RQ-A's older 'bulk' decision lost to the newer 'judgment' receipt;
    // RQ-E's post-window 'standard' receipt (ts after untilMs) never applied.
    expect(report.byWorkClass.map((g) => g.name)).toEqual(['bulk', 'judgment', 'standard', 'unattributed']);
    expect(workClass(report, 'judgment')).toMatchObject({
      launched: 2, finished: 2, failedFinishes: 1, published: 2,
      merged: 2, reverted: 1, followedUp: 1, pending: 0, unobserved: 0,
    });
    expect(workClass(report, 'judgment')!.durability).toMatchObject({ resolved: 2, rate: 0 });
    expect(workClass(report, 'bulk')).toMatchObject({
      launched: 2, finished: 0, published: 2,
      merged: 2, regressed: 1, pending: 1,
    });
    expect(workClass(report, 'bulk')!.durability).toMatchObject({ resolved: 1, rate: 0 });
    // RQ-D closed without merging: its class sees the activity flow but
    // no merge evidence.
    expect(workClass(report, 'standard')).toMatchObject({
      launched: 1, finished: 1, emptyFinishes: 1, published: 1, closed: 1, merged: 0,
    });
    expect(workClass(report, 'unattributed')).toMatchObject({
      launched: 1, published: 1, merged: 1, unobserved: 1,
    });
    expect(workClass(report, 'unattributed')!.durability.rate).toBeNull();
    // The class dimension ranks beside lane/tier/model on resolved merges.
    expect(report.ranked.filter((r) => r.kind === 'work-class').map((r) => r.name).sort()).toEqual(['bulk', 'judgment']);
    const text = formatFleetEvalReport(report);
    expect(text).toContain('By work class:');
    expect(text).toContain('judgment: 2 merged');
    expect(text).toContain('market healthy');
  });

  it('reports the market source honestly when the journal is absent or skipped', async () => {
    const missing = await build({ marketText: null });
    expect(missing.sources.market).toEqual({ state: 'missing', truncated: false, classifiedJobs: 0 });
    expect(missing.byWorkClass.map((g) => g.name)).toEqual(['unattributed']);
    expect(missing.byWorkClass[0]).toMatchObject({ launched: 6, published: 6, merged: 5 });
    const unreported = await build();
    expect(unreported.sources.market).toEqual({ state: 'unreported', truncated: false, classifiedJobs: 0 });
    expect(unreported.pullRequests.every((p) => p.workClass === null)).toBe(true);
    const tail = await build({ marketText: { text: await marketFixture(), truncated: true } });
    expect(tail.sources.market).toEqual({ state: 'healthy', truncated: true, classifiedJobs: 6 });
    expect(formatFleetEvalReport(tail)).toContain('market healthy (truncated)');
  });

  it('rolls post-merge durability up by the recorded batch source-area label', async () => {
    const jobsText = [
      // Batch A: two members claimed under area 'src/core'; the shared
      // session's publish/outcome rows key on RQ-BATCH-A and inherit it.
      { event: 'batch_claim', job: 'RQ-M1', batch: 'RQ-BATCH-A', repo: 'phantom', lane: 'devin', tier: 'work', area: 'src/core', model: 'swe-2', ts: '2026-11-05T00:00:00Z' },
      { event: 'batch_claim', job: 'RQ-M2', batch: 'RQ-BATCH-A', repo: 'phantom', lane: 'devin', tier: 'work', area: 'src/core', model: 'swe-2', ts: '2026-11-05T00:00:01Z' },
      { event: 'claim', job: 'RQ-BATCH-A', repo: 'phantom', lane: 'devin', tier: 'work', ts: '2026-11-05T00:02:00Z' },
      { event: 'launch', job: 'RQ-BATCH-A', lane: 'devin', tier: 'work', model: 'swe-2', ts: '2026-11-05T00:03:00Z' },
      { event: 'finish', job: 'RQ-BATCH-A', lane: 'devin', exit_code: 0, ts: '2026-11-05T03:00:00Z' },
      { event: 'publish', job: 'RQ-BATCH-A', url: 'https://github.com/ashlrai/phantom/pull/600', ts: '2026-11-05T03:10:00Z' },
      { event: 'outcome', job: 'RQ-BATCH-A', url: 'https://github.com/ashlrai/phantom/pull/600', state: 'MERGED', mergedAt: '2026-11-04T10:00:00Z', ts: '2026-11-04T10:00:00Z' },
      // Batch B: one member under area 'docs', session merges pull/601.
      { event: 'batch_claim', job: 'RQ-M3', batch: 'RQ-BATCH-B', repo: 'phantom', lane: 'codex', tier: 'fast', area: 'docs', model: 'gpt-x', ts: '2026-11-05T01:00:00Z' },
      { event: 'claim', job: 'RQ-BATCH-B', repo: 'phantom', lane: 'codex', tier: 'fast', ts: '2026-11-05T01:02:00Z' },
      { event: 'launch', job: 'RQ-BATCH-B', lane: 'codex', tier: 'fast', model: 'gpt-x', ts: '2026-11-05T01:03:00Z' },
      { event: 'finish', job: 'RQ-BATCH-B', lane: 'codex', exit_code: 0, ts: '2026-11-05T04:00:00Z' },
      { event: 'publish', job: 'RQ-BATCH-B', url: 'https://github.com/ashlrai/phantom/pull/601', ts: '2026-11-05T04:10:00Z' },
      { event: 'outcome', job: 'RQ-BATCH-B', url: 'https://github.com/ashlrai/phantom/pull/601', state: 'MERGED', mergedAt: '2026-11-04T11:00:00Z', ts: '2026-11-04T11:00:00Z' },
      // A solo job carries no batch area: its merge lands 'unattributed'.
      { event: 'enqueue', job: 'RQ-SOLO', repo: 'phantom', lane: 'devin', tier: 'work', ts: '2026-11-05T02:00:00Z' },
      { event: 'claim', job: 'RQ-SOLO', repo: 'phantom', lane: 'devin', tier: 'work', ts: '2026-11-05T02:01:00Z' },
      { event: 'launch', job: 'RQ-SOLO', lane: 'devin', tier: 'work', model: 'swe-2', ts: '2026-11-05T02:02:00Z' },
      { event: 'finish', job: 'RQ-SOLO', lane: 'devin', exit_code: 0, ts: '2026-11-05T05:00:00Z' },
      { event: 'publish', job: 'RQ-SOLO', url: 'https://github.com/ashlrai/phantom/pull/602', ts: '2026-11-05T05:10:00Z' },
      { event: 'outcome', job: 'RQ-SOLO', url: 'https://github.com/ashlrai/phantom/pull/602', state: 'MERGED', mergedAt: '2026-11-04T12:00:00Z', ts: '2026-11-04T12:00:00Z' },
    ].map((row) => JSON.stringify(row)).join('\n');
    const prsTexts = [JSON.stringify([
      { url: 'https://github.com/ashlrai/phantom/pull/600', state: 'MERGED', mergedAt: '2026-11-04T10:00:00Z', title: 'core batch work', files: ['src/core/x.ts'] },
      { url: 'https://github.com/ashlrai/phantom/pull/601', state: 'MERGED', mergedAt: '2026-11-04T11:00:00Z', title: 'docs batch work', files: ['docs/x.md'] },
      { url: 'https://github.com/ashlrai/phantom/pull/602', state: 'MERGED', mergedAt: '2026-11-04T12:00:00Z', title: 'solo work', files: ['src/cli/y.ts'] },
      // A gh-only community merge: no producing job, so it never enters
      // the fleet-machinery dimensions including area.
      { url: 'https://github.com/ashlrai/phantom/pull/700', state: 'MERGED', mergedAt: '2026-11-04T09:00:00Z', title: 'outside work', files: ['src/core/z.ts'], author: { login: 'community-dev' } },
    ])];
    const report = await build({
      jobsText,
      prsTexts,
      observations: null,
      revertJoin: { keys: new Set(['ashlrai/phantom#600']), ledgerState: 'read' },
    });
    expect(report.merges).toMatchObject({ total: 4, attributed: 3, unattributed: 1 });
    // Per-PR rows expose the standing label; the gh-only merge stays null.
    expect(pr(report, '/pull/600')).toMatchObject({ jobId: 'RQ-BATCH-A', area: 'src/core', durability: 'reverted' });
    expect(pr(report, '/pull/601')).toMatchObject({ jobId: 'RQ-BATCH-B', area: 'docs', durability: 'stable' });
    expect(pr(report, '/pull/602')).toMatchObject({ jobId: 'RQ-SOLO', area: null, durability: 'stable' });
    expect(pr(report, '/pull/700')).toMatchObject({ jobId: null, area: null, durability: 'stable' });
    expect(report.byArea.map((g) => g.name)).toEqual(['docs', 'src/core', 'unattributed']);
    expect(area(report, 'src/core')).toMatchObject({
      launched: 1, finished: 1, published: 1, merged: 1, reverted: 1, stable: 0,
    });
    expect(area(report, 'src/core')!.durability).toMatchObject({ resolved: 1, rate: 0 });
    expect(area(report, 'docs')).toMatchObject({
      launched: 1, finished: 1, published: 1, merged: 1, stable: 1,
    });
    expect(area(report, 'docs')!.durability).toMatchObject({ resolved: 1, rate: 1 });
    // Solo work and the community merge's absence: unattributed holds only
    // the solo job's flow and merge — the gh-only row never enters.
    expect(area(report, 'unattributed')).toMatchObject({
      launched: 1, finished: 1, published: 1, merged: 1, stable: 1,
    });
    expect(report.ranked.filter((r) => r.kind === 'area').map((r) => r.name).sort()).toEqual(['docs', 'src/core', 'unattributed']);
    const text = formatFleetEvalReport(report);
    expect(text).toContain('By area:');
    expect(text).toContain('src/core: 1 merged');
    expect(text).toContain('docs: 1 merged');
  });

  it('joins the standing revert set and red-master breakage journal into durability', async () => {
    const report = await build({
      revertJoin: {
        keys: new Set(['ashlrai/phantom#106', 'ashlrai/lexicon#9', 'ashlrai/locus#50']),
        ledgerState: 'read',
      },
      breakageJoin: {
        keys: new Set(['ashlrai/phantom#104']),
        state: 'read',
        truncated: false,
      },
    });
    // Recorded evidence flips verdicts the gh export alone left stable,
    // pending or unobserved — including #50 still inside the 72h window:
    // a landed revert is a landed revert, window or not.
    expect(pr(report, '/pull/106')).toMatchObject({
      durability: 'reverted', durabilityBasis: 'revert-ledger', durabilityConfidence: 'deterministic',
    });
    expect(pr(report, '/pull/104')).toMatchObject({
      durability: 'regressed', durabilityBasis: 'red-master', durabilityConfidence: 'deterministic',
    });
    expect(pr(report, '/pull/50')).toMatchObject({ durability: 'reverted', durabilityBasis: 'revert-ledger' });
    // #9 has no gh row and its repo sits outside the export's coverage —
    // the standing set still marks it where the gh heuristics cannot.
    expect(pr(report, '/pull/9')).toMatchObject({ durability: 'reverted', durabilityBasis: 'revert-ledger' });
    expect(report.sources.revertLedger).toEqual({ state: 'read' });
    expect(report.sources.redMaster).toEqual({ state: 'read', truncated: false });
    // The flips move the resolved tallies: no stable or pending merges
    // remain and the formerly-unobserved ledger merge resolved adverse.
    expect(report.merges).toMatchObject({
      stable: 0, reverted: 5, regressed: 2, followedUp: 1, pending: 0, unobserved: 0,
      resolved: 8, fleetIQ: 0,
    });
    expect(repo(report, 'ashlrai/phantom')).toMatchObject({ merged: 6, stable: 0, reverted: 3, regressed: 2, followedUp: 1 });
    expect(author(report, 'unknown')).toMatchObject({ merged: 2, stable: 0, reverted: 2, unobserved: 0 });
  });

  it('keeps the strongest evidence channel basis when standing sets agree', async () => {
    const report = await build({
      revertJoin: { keys: new Set(['ashlrai/phantom#100', 'ashlrai/phantom#105']), ledgerState: 'read' },
      breakageJoin: { keys: new Set(['ashlrai/phantom#101', 'ashlrai/phantom#103']), state: 'read', truncated: false },
    });
    // The signed observation ledger's mergeCommit-keyed verdict keeps its
    // basis on an equal-rank tie; the recorded revert set outranks the gh
    // title convention on the same tie.
    expect(pr(report, '/pull/105')).toMatchObject({ durability: 'reverted', durabilityBasis: 'observation-ledger' });
    expect(pr(report, '/pull/100')).toMatchObject({ durability: 'reverted', durabilityBasis: 'revert-ledger' });
    // A deterministic red-master culprit outranks the gh follow-up
    // heuristic and the heuristic observation row alike.
    expect(pr(report, '/pull/101')).toMatchObject({ durability: 'regressed', durabilityBasis: 'red-master' });
    expect(pr(report, '/pull/103')).toMatchObject({ durability: 'regressed', durabilityBasis: 'red-master' });
  });

  it('reports the standing-evidence sources honestly without or with empty joins', async () => {
    const bare = await build();
    expect(bare.sources.revertLedger).toEqual({ state: 'unreported' });
    expect(bare.sources.redMaster).toEqual({ state: 'unreported', truncated: false });
    // A degraded read state propagates while empty key sets change
    // nothing — merges identical to the no-join baseline.
    const degraded = await build({
      revertJoin: { keys: new Set<string>(), ledgerState: 'unreadable' },
      breakageJoin: { keys: new Set<string>(), state: 'missing', truncated: false },
    });
    expect(degraded.sources.revertLedger).toEqual({ state: 'unreadable' });
    expect(degraded.sources.redMaster).toEqual({ state: 'missing', truncated: false });
    expect(degraded.pullRequests).toEqual(bare.pullRequests);
    expect(degraded.merges).toEqual(bare.merges);
  });
});

describe('formatFleetEvalReport', () => {
  it('renders a readable weekly summary', async () => {
    const text = formatFleetEvalReport(await build());
    expect(text).toContain('Fleet IQ (7d');
    expect(text).toContain('33.3 durable');
    expect(text).toContain('By lane');
    expect(text).toContain('devin: 2 merged');
    expect(text).toContain('Most durable');
    expect(text).toContain('community-seats unreported');
    expect(text).not.toContain('Community seats');
  });

  it('renders the community-seat section with honest denominators and coverage', async () => {
    const text = formatFleetEvalReport(await build({
      communitySeats: seatsRead({
        truncated: true, ignored_rows: 3,
        coverage: { scan_at: '2026-11-06T01:00:00.000Z', source_state: 'degraded', revert_ledger: 'unreadable', degraded_repos: ['ashlrai/other'] },
      }),
    }));
    expect(text).toContain('Community seats (outside-PR outcome journal, 7d');
    expect(text).toContain('cursor: 2 merged (1 kept/1 reverted/0 unknown), durability 50.0% (2 resolved), 1 closed-unmerged, closed-ttc 45m mean over 1');
    expect(text).toContain('closed-reviews 1 reviewed/0 unreviewed/0 approved/1 changes-requested/0 review-required over 1');
    expect(text).toContain('closed-ci 0 green/1 red/0 pending/0 no-checks over 1');
    expect(text).toContain('closed-diff 40 lines/3 files mean over 1');
    expect(text).toContain('2 repos, ttm 30.5m mean over 2');
    expect(text).toContain('1 reviewed/0 unreviewed/1 approved/0 changes-requested/0 review-required over 1');
    expect(text).toContain('1 green/1 red/0 pending/0 no-checks over 2');
    expect(text).toContain('100.5 lines/3 files mean over 2');
    expect(text).toContain('retained tail only');
    expect(text).toContain('3 journal lines failed validation');
    expect(text).toContain("sourceState 'degraded'");
    expect(text).toContain("revert ledger read as 'unreadable'");
    expect(text).toContain('partial repo reads: ashlrai/other');
    expect(text).toContain('community-seats read (truncated)');
    expect(text).toContain('community areas (journaled file-path labels');
    expect(text).toContain('src/core: 2 merged (1 kept/1 reverted/0 unknown), 1 closed-unmerged, 1 agent');
    expect(text).toContain('area coverage: 1 submission(s) carried no area evidence, 0 recorded no directory surface');
  });

  it('renders an honest empty community-seat section', async () => {
    const text = formatFleetEvalReport(await build({
      communitySeats: seatsRead({ seats: [], areas: { cells: [], unknown: 0, empty: 0 } }),
    }));
    expect(text).toContain('Community seats');
    expect(text).toContain('no outside merges or closures journaled inside the window');
    expect(text).not.toContain('community areas');
    expect(text).not.toContain('area coverage');
  });
});

describe('cmdFleetEvalReport', () => {
  const depsFor = async () => ({
    read: async (path: string) => {
      if (path === join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl')) return jobsFixture();
      if (path === 'prs.json') return prsFixture();
      return null;
    },
    observations: () => ({
      sourceState: 'healthy', observations: OBS.map((o) => ({ ...o })),
    }) as unknown as PostMergeObservationReadResult,
    communitySeats: async () => seatsRead(),
    now: () => NOW,
  });

  it('prints JSON, wires args, and registers the verb', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const deps = await depsFor();
    expect(await cmdFleetEvalReport(['--json', '--prs', 'prs.json'], deps)).toBe(0);
    const report = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(report.schema).toBe('fleet.eval-report.v1');
    expect(report.merges.total).toBe(8);
    expect(await cmdFleetEvalReport(['--days', '1', '--prs', 'prs.json'], deps)).toBe(0);
    expect(String(out.mock.lastCall![0])).toContain('Fleet IQ (1d');
    expect(await cmdFleetEvalReport(['--help'])).toBe(0);
    expect(typeof (await FLEET_SUBCOMMAND_LOADERS['eval-report']!()).cmdFleetEvalReport).toBe('function');
  });

  it('rejects bad args, reports empty inputs and degrades missing --prs files', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const deps = await depsFor();
    for (const args of [['--days'], ['--days', '0'], ['--days', '1.5'], ['--until', 'never'], ['--json', '--json'], ['bogus'], ['--prs']]) {
      expect(await cmdFleetEvalReport(args, deps)).toBe(2);
    }
    // Nothing readable at all: exit 1 with a plain error, no report.
    expect(await cmdFleetEvalReport(['--no-observations'], { read: async () => null, now: () => NOW })).toBe(1);
    // An unreadable --prs file warns but still reports from other sources.
    expect(await cmdFleetEvalReport(['--prs', 'missing.json'], deps)).toBe(0);
    expect(String(err.mock.lastCall![0])).toContain('1 --prs file(s) unreadable');
    expect(out).toHaveBeenCalled();
  });

  it('answers a --json run with no inputs as the report envelope', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // Every input unreadable: the same failure as the text-mode case above,
    // but --json still gets a typed verdict on stdout — the schema the
    // success path emits, readOnly and a fixed error reason that names no
    // path or ledger content.
    const deps = { read: async () => null, now: () => NOW };
    expect(await cmdFleetEvalReport(['--json', '--no-observations'], deps)).toBe(1);
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.eval-report.v1', readOnly: true, error: 'no eval-report inputs available',
    });
    expect(String(err.mock.lastCall![0])).toContain('no eval-report inputs available');
    // Text mode keeps the stderr sentence and writes nothing to stdout.
    out.mockClear();
    expect(await cmdFleetEvalReport(['--no-observations'], deps)).toBe(1);
    expect(out).not.toHaveBeenCalled();
  });

  it('wires --community/--days/--until into the seats read and --no-community skips it', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const calls: { journalPath?: string; windowDays?: number; now?: Date }[] = [];
    const deps = {
      ...(await depsFor()),
      communitySeats: async (opts: { journalPath?: string; windowDays?: number; now?: Date }) => {
        calls.push(opts);
        return seatsRead();
      },
    };
    expect(await cmdFleetEvalReport(['--json', '--days', '3', '--until', '2026-11-06T00:00:00Z', '--community', 'journal.jsonl'], deps)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ journalPath: 'journal.jsonl', windowDays: 3 });
    expect(calls[0]!.now).toEqual(new Date(Date.parse('2026-11-06T00:00:00Z')));
    const report = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(report.communitySeats?.seats).toEqual([SEAT]);
    expect(report.sources.communitySeats.state).toBe('read');

    // --no-community skips the read entirely: 'unreported', never 'missing'.
    calls.length = 0;
    expect(await cmdFleetEvalReport(['--json', '--no-community'], deps)).toBe(0);
    expect(calls).toHaveLength(0);
    const skipped = JSON.parse(String(out.mock.lastCall![0])) as FleetEvalReport;
    expect(skipped.communitySeats).toBeNull();
    expect(skipped.sources.communitySeats.state).toBe('unreported');

    // A thrown read degrades to 'unreadable', never a command failure.
    const throwing = {
      ...(await depsFor()),
      communitySeats: async () => { throw new Error('boom'); },
    };
    expect(await cmdFleetEvalReport(['--json'], throwing)).toBe(0);
    const degraded = JSON.parse(String(out.mock.lastCall![0])) as FleetEvalReport;
    expect(degraded.sources.communitySeats.state).toBe('unreadable');
    expect(degraded.communitySeats).toBeNull();
  });

  it('folds a real outside-PR outcome journal through --community', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-community-'));
    const journal = join(dir, 'outside-pr-outcomes.jsonl');
    const outcome = (over: Record<string, unknown>) => JSON.stringify({
      v: 1, kind: 'fleet.outside-pr-outcome.v1', at: '2026-11-06T00:00:00Z',
      repo: 'ashlrai/phantom', number: 501, title: 'outside fix', author: 'ext',
      agent: null, model: null, mergedAt: '2026-11-05T10:00:00Z',
      createdAt: '2026-11-01T10:00:00Z', reviews: null, ci: null, diff: null,
      reverted: 'unknown', ...over,
    });
    const scan = JSON.stringify({
      v: 1, kind: 'fleet.outside-pr-scan.v1', at: '2026-11-06T01:00:00Z',
      sourceState: 'healthy', windowDays: 30, since: '2026-10-08T00:00:00Z',
      revertLedger: 'read',
      repos: [{ repo: 'ashlrai/phantom', state: 'healthy', listed: 4, hitLimit: false, prs: 2 }],
    });
    writeFileSync(journal, [
      outcome({ agent: 'cursor', reverted: 'no', ci: 'success', reviews: { decision: 'APPROVED', latest: 1 }, diff: { additions: 80, deletions: 20, changedFiles: 3 } }),
      outcome({ number: 502, agent: 'devin', reverted: 'yes' }),
      outcome({ number: 503, agent: null, reverted: 'unknown' }),
      scan,
      'not json{',
    ].join('\n') + '\n');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    // No communitySeats dep: the default readOutsidePrCommunitySeats runs.
    // Pin the runs root to an empty dir so the ambient ASHLR_RUNS_DIR (or a
    // real ~/.ashlr-runs) can never leak journal evidence into the baseline.
    vi.stubEnv('ASHLR_RUNS_DIR', join(dir, 'runs'));
    const deps = {
      read: async (path: string) => {
        if (path === join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl')) return jobsFixture();
        return null;
      },
      observations: () => ({ sourceState: 'healthy', observations: [] }) as unknown as PostMergeObservationReadResult,
      now: () => NOW,
    };
    // Baseline without the journal: the default runs-root path is absent in
    // the hermetic home, so the section reports 'missing' with no tallies.
    expect(await cmdFleetEvalReport(['--json', '--days', '30'], deps)).toBe(0);
    const baseline = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(baseline.sources.communitySeats.state).toBe('missing');
    expect(baseline.communitySeats).toBeNull();

    expect(await cmdFleetEvalReport(['--json', '--days', '30', '--community', journal], deps)).toBe(0);
    const report = JSON.parse(String(out.mock.calls[1]![0])) as FleetEvalReport;
    expect(report.sources.communitySeats).toMatchObject({ state: 'read', ignored: 1 });
    expect(report.communitySeats?.windowDays).toBe(30);
    expect(report.communitySeats?.coverage).toEqual({ scan_at: '2026-11-06T01:00:00Z', source_state: 'healthy', revert_ledger: 'read', degraded_repos: [] });
    const byAgent = new Map((report.communitySeats?.seats ?? []).map((s) => [s.agent, s]));
    expect(byAgent.get('cursor')).toMatchObject({ prs: 1, kept: 1, reverted: 0, unknown: 0, ci_passed: 1 });
    expect(byAgent.get('devin')).toMatchObject({ prs: 1, kept: 0, reverted: 1 });
    expect(byAgent.get(null)).toMatchObject({ prs: 1, unknown: 1 });
    // Community merges are advisory context: cohort, groups and rankings
    // are identical with and without the journal read.
    expect(report.merges).toEqual(baseline.merges);
    expect(report.pullRequests).toEqual(baseline.pullRequests);
    expect(report.byLane).toEqual(baseline.byLane);
    expect(report.ranked).toEqual(baseline.ranked);
  });

  it('reads the newest bounded tail of an oversized jobs ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-report-tail-'));
    const file = join(dir, 'jobs.jsonl');
    // Append-only ledger larger than the 16 MiB tail window: the head sentinel
    // must fall outside the window and the newest outcome row must still fold.
    const limit = 16 * 1024 * 1024;
    const recent = JSON.stringify({
      state: 'MERGED', mergedAt: '2026-11-06T00:00:00Z',
      url: 'https://github.com/ashlrai/phantom/pull/901', job: 'RQ-TAIL',
    });
    writeFileSync(file, 'HEAD-SENTINEL\n' + 'A'.repeat(limit) + '\n' + recent + '\n');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const deps = {
      observations: () => ({ sourceState: 'healthy', observations: [] }) as unknown as PostMergeObservationReadResult,
      now: () => NOW,
    };
    expect(await cmdFleetEvalReport(['--jobs', file, '--json'], deps)).toBe(0);
    const report = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(report.sources.jobs).toMatchObject({ state: 'healthy', truncated: true, rows: 1 });
    expect(report.merges.total).toBe(1);
    expect(report.merges.attributed).toBe(1);
    // Human output names the bounded window.
    expect(await cmdFleetEvalReport(['--jobs', file], deps)).toBe(0);
    expect(String(out.mock.lastCall![0])).toContain('jobs healthy (truncated)');
  });

  it('reads the work-market journal beside --jobs, honors --market and --no-market', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const marketPath = join(homedir(), '.ashlr-runs', 'metrics', 'work-market.jsonl');
    const deps = {
      read: async (path: string) => {
        if (path === join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl')) return jobsFixture();
        if (path === marketPath) return marketFixture();
        if (path === 'market.jsonl') return marketFixture();
        return null;
      },
      observations: () => ({ sourceState: 'healthy', observations: [] }) as unknown as PostMergeObservationReadResult,
      now: () => NOW,
    };
    // Default: work-market.jsonl beside the jobs ledger feeds byWorkClass.
    expect(await cmdFleetEvalReport(['--json'], deps)).toBe(0);
    const report = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(report.sources.market).toEqual({ state: 'healthy', truncated: false, classifiedJobs: 6 });
    expect(report.byWorkClass.map((g) => g.name)).toEqual(['bulk', 'judgment', 'standard', 'unattributed']);
    // --market overrides the path.
    expect(await cmdFleetEvalReport(['--json', '--market', 'market.jsonl'], deps)).toBe(0);
    const overridden = JSON.parse(String(out.mock.lastCall![0])) as FleetEvalReport;
    expect(overridden.sources.market.state).toBe('healthy');
    // --no-market skips the read: 'unreported', never 'missing'.
    expect(await cmdFleetEvalReport(['--json', '--no-market'], deps)).toBe(0);
    const skipped = JSON.parse(String(out.mock.lastCall![0])) as FleetEvalReport;
    expect(skipped.sources.market).toEqual({ state: 'unreported', truncated: false, classifiedJobs: 0 });
    expect(skipped.byWorkClass.map((g) => g.name)).toEqual(['unattributed']);
    // A --jobs sibling default: the market read follows the jobs directory.
    const seen: string[] = [];
    const siblingDeps = {
      ...deps,
      read: async (path: string) => {
        seen.push(path);
        if (path === '/tmp/queue/jobs.jsonl') return jobsFixture();
        if (path === '/tmp/queue/work-market.jsonl') return marketFixture();
        return deps.read(path);
      },
    };
    expect(await cmdFleetEvalReport(['--json', '--jobs', '/tmp/queue/jobs.jsonl'], siblingDeps)).toBe(0);
    expect(seen).toContain('/tmp/queue/work-market.jsonl');
    const sibling = JSON.parse(String(out.mock.lastCall![0])) as FleetEvalReport;
    expect(sibling.sources.market.state).toBe('healthy');
  });

  it('wires the standing revert and red-master joins through deps', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const seen: string[] = [];
    const deps = {
      ...(await depsFor()),
      revertJoin: () => ({ keys: new Set(['ashlrai/phantom#106']), ledgerState: 'read' as const }),
      breakageJoin: async (path: string) => {
        seen.push(path);
        return { keys: new Set(['ashlrai/phantom#104']), state: 'read' as const, truncated: false };
      },
    };
    expect(await cmdFleetEvalReport(['--json', '--prs', 'prs.json'], deps)).toBe(0);
    const report = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(report.sources.revertLedger).toEqual({ state: 'read' });
    expect(report.sources.redMaster).toEqual({ state: 'read', truncated: false });
    expect(report.pullRequests.find((p) => p.url.endsWith('/pull/106')))
      .toMatchObject({ durability: 'reverted', durabilityBasis: 'revert-ledger' });
    expect(report.pullRequests.find((p) => p.url.endsWith('/pull/104')))
      .toMatchObject({ durability: 'regressed', durabilityBasis: 'red-master' });
    // The breakage read resolves red-master.jsonl beside the jobs ledger.
    expect(seen).toEqual([join(homedir(), '.ashlr-runs', 'metrics', 'red-master.jsonl')]);

    // A throwing join read degrades its sources state, never the command.
    const throwing = {
      ...(await depsFor()),
      revertJoin: () => { throw new Error('boom'); },
      breakageJoin: async () => { throw new Error('boom'); },
    };
    expect(await cmdFleetEvalReport(['--json', '--prs', 'prs.json'], throwing)).toBe(0);
    const degraded = JSON.parse(String(out.mock.lastCall![0])) as FleetEvalReport;
    expect(degraded.sources.revertLedger.state).toBe('unreadable');
    expect(degraded.sources.redMaster.state).toBe('unreadable');
    expect(degraded.pullRequests.find((p) => p.url.endsWith('/pull/104'))!.durability).toBe('stable');
  });

  it('reads red-master.jsonl beside --jobs through the default breakage join', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-red-master-'));
    const metrics = join(dir, 'metrics');
    mkdirSync(metrics, { recursive: true });
    writeFileSync(join(metrics, 'jobs.jsonl'), await jobsFixture());
    const prsPath = join(dir, 'prs.json');
    writeFileSync(prsPath, await prsFixture());
    writeFileSync(join(metrics, 'red-master.jsonl'), JSON.stringify({
      detected_et: '2026-11-05 01:00:00 EST', culprit_sha: null, culprit_pr: 104,
      fix_pr: null, fixed_et: null, minutes_to_fix: null,
    }) + '\n');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // No join deps and no read override: the default file reads run —
    // jobs.jsonl and red-master.jsonl resolve beside each other while
    // the scan journal is absent in the hermetic home ('missing', no
    // keys).
    const deps = {
      observations: () => ({ sourceState: 'healthy', observations: [] }) as unknown as PostMergeObservationReadResult,
      communitySeats: async () => seatsRead(),
      now: () => NOW,
    };
    expect(await cmdFleetEvalReport(['--json', '--jobs', join(metrics, 'jobs.jsonl'), '--prs', prsPath], deps)).toBe(0);
    const report = JSON.parse(String(out.mock.calls[0]![0])) as FleetEvalReport;
    expect(report.sources.redMaster).toEqual({ state: 'read', truncated: false });
    expect(report.sources.revertLedger.state).toBe('missing');
    expect(report.pullRequests.find((p) => p.url.endsWith('/pull/104')))
      .toMatchObject({ durability: 'regressed', durabilityBasis: 'red-master' });
    // Untouched merges keep their gh/observation verdicts.
    expect(report.pullRequests.find((p) => p.url.endsWith('/pull/106'))!.durability).toBe('stable');
  });
});
