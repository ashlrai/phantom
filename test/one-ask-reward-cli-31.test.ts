import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cmdFleetLaneReward } from '../src/cli/fleet-lane-reward.js';
import { defaultLaneRewardDeps, foldLaneRewardAttempts, readLaneReward, type LaneRewardDeps }
  from '../src/core/fleet/lane-reward.js';
import { inspectOneAskReward } from '../src/core/fleet/one-ask-reward.js';
import type { Proposal } from '../src/core/types.js';

const NOW = Date.parse('2026-10-31T12:00:00Z');
/** Plainly fake fixture ids and urls; none exist on any real host. */
const URL = (n: number) => `https://github.com/fake-org/fake-repo/pull/${n}`;
const rows = (...values: Record<string, unknown>[]): string => values.map(v => JSON.stringify(v)).join('\n') + '\n';
const read = (text: string | null) => async () => text;
const deps = (partial: Partial<LaneRewardDeps> = {}): Partial<LaneRewardDeps> =>
  ({ proposal: () => null, nowMs: () => NOW, ...partial });

async function run(args: string[], partial: Partial<LaneRewardDeps> = {}) {
  let out = '', err = '';
  const stdout = process.stdout.write, stderr = process.stderr.write;
  process.stdout.write = ((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => { err += String(c); return true; }) as typeof process.stderr.write;
  try { return { code: await cmdFleetLaneReward(args, deps(partial)), out, err }; }
  finally { process.stdout.write = stdout; process.stderr.write = stderr; }
}

let home: string | undefined;
afterEach(() => { if (home !== undefined) rmSync(home, { recursive: true, force: true }); });

describe('fleet lane-reward', () => {
  it('folds lifecycle rows into per-lane scored and unscored attempts', async () => {
    const text = rows(
      { event: 'launch', job: 'RQ-FAKE-A1', lane: 'lane-a' },
      { event: 'finish', job: 'RQ-FAKE-A1', lane: 'lane-a', tokens_total: 1200 },
      { event: 'publish', job: 'RQ-FAKE-A1', lane: 'lane-a', url: URL(1) },
      { event: 'finish', job: 'RQ-FAKE-A2', lane: 'lane-a', tokens_total: 800 },
      { event: 'outcome', job: 'RQ-FAKE-A2', lane: 'lane-a', state: 'MERGED', ttm_s: 600, ts: '2026-10-31T04:00:00Z' },
      { event: 'launch', job: 'RQ-FAKE-A3', lane: 'lane-a' },
      { event: 'finish', job: 'RQ-FAKE-B1', lane: 'lane-b' },
      { event: 'publish', job: 'RQ-FAKE-B1', lane: 'lane-b', url: URL(2) },
      { event: 'finish', job: 'RQ-FAKE-B2', lane: 'lane-b', tokens_total: 500 },
      { event: 'publish', job: 'RQ-FAKE-B2', lane: 'lane-b', url: URL(3) },
      { event: 'precheck_skip', job: 'RQ-FAKE-B9', lane: 'lane-b' },
    );
    const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
    expect(report).toMatchObject({ schema: 'fleet.lane-reward.v1', readOnly: true, source: 'healthy', weight: 1,
      attempts: 5, scored: 2, unscored: 3, meanReward: 0 });
    expect(report.lanes.map(lane => lane.lane)).toEqual(['lane-a', 'lane-b']);
    expect(report.lanes[0]).toMatchObject({ attempts: 3, scored: 1, unscored: 2, meanReward: 0,
      outcomes: { published: 1, stable: 0, reverted: 0 },
      reasons: { 'proposal-unavailable': 1, unresolved: 1 } });
    expect(report.lanes[1]).toMatchObject({ attempts: 2, scored: 1, unscored: 1, meanReward: 0,
      reasons: { 'invalid-usage': 1 } });
  });

  it('preserves lane evidence through unknown receipts and groups missing lanes as unattributed', async () => {
    const report = await readLaneReward({ deps: deps({ jobsText: read(rows(
      { event: 'launch', job: 'RQ-FAKE-L1', lane: 'lane-a' },
      { event: 'finish', job: 'RQ-FAKE-L1', lane: 'unknown', tokens_total: 120 },
      { event: 'publish', job: 'RQ-FAKE-L1', lane: 'UNKNOWN', url: URL(11) },
      { event: 'finish', job: 'RQ-FAKE-L2', lane: 'unknown', pool: 'lane-b', tokens_total: 80 },
      { event: 'finish', job: 'RQ-FAKE-L3', pool: 'unknown', tokens_total: 50 },
    )) }) });
    expect(report.lanes).toMatchObject([
      { lane: 'lane-a', tokensMeasured: 120, outcomes: { published: 1 } },
      { lane: 'lane-b', tokensMeasured: 80 },
      { lane: 'unattributed', tokensMeasured: 50 },
    ]);
  });

  it('bounds spend, PR ownership and terminal evidence by the report time', async () => {
    const at = '2026-10-31T12:00:00Z';
    const future = '2026-10-31T12:00:01Z';
    const first = 'RQ-FAKE-T1';
    const second = 'RQ-FAKE-T2';
    const jobsText = read(rows(
      { event: 'finish', job: first, lane: 'lane-a', tokens_total: 120 },
      { event: 'publish', job: first, url: URL(21), ts: at },
      { event: 'merged', url: URL(21), mergedAt: at },
      { event: 'finish', job: first, lane: 'lane-b', tokens_total: 900, ts: future },
      { event: 'publish', job: second, url: URL(21), ts: future },
      { event: 'closed', job: first, ts: at, closedAt: future },
      { event: 'merged', job: second, ts: future, mergedAt: at },
    ));
    const score: LaneRewardDeps['score'] = input => input.outcome.kind === 'merged'
      ? { state: 'scored', outcome: 'stable', rewardPerToken: 0.001 }
      : { state: 'scored', outcome: 'published', rewardPerToken: 0 };
    const proposal: LaneRewardDeps['proposal'] = id => ({ id } as Proposal);
    const report = await readLaneReward({ deps: deps({ jobsText, score, proposal }) });
    expect(report).toMatchObject({ attempts: 1, tokensMeasured: 120, verifiedResults: 1 });
    expect(report.lanes).toMatchObject([{ lane: 'lane-a', outcomes: { stable: 1 } }]);

    const later = await readLaneReward({
      deps: deps({ jobsText, score, proposal, nowMs: () => Date.parse(future) }),
    });
    expect(later).toMatchObject({ attempts: 2, tokensMeasured: 900, verifiedResults: 0 });
  });

  it('uses the latest measured finish despite late arrivals and replays', async () => {
    const job = 'RQ-FAKE-USAGE';
    const old = { event: 'finish', job, tokens_total: 100, ts: '2026-10-31T09:00:00Z' };
    const latest = { event: 'finish', job, tokens_total: 200, ts: '2026-10-31T10:00:00Z' };
    const undated = { event: 'finish', job, tokens_total: 300 };
    const report = await readLaneReward({ deps: deps({ jobsText: read(rows(
      old, latest, old, latest, undated,
    )) }) });
    expect(report).toMatchObject({ attempts: 1, tokensMeasured: 200 });
  });

  it('withholds conflicting measurements until a newer measured finish', () => {
    const job = 'RQ-FAKE-USAGE';
    const first = { event: 'finish', job, tokens_total: 100, ts: '2026-10-31T09:00:00Z' };
    const conflict = { ...first, tokens_total: 200 };
    const later = { ...first, tokens_total: 300, ts: '2026-10-31T10:00:00Z' };
    const undated = { event: 'finish', job, tokens_total: 400 };
    expect(foldLaneRewardAttempts(rows(first, conflict, first, undated)).attempts.get(job)?.tokens).toBeNull();
    expect(foldLaneRewardAttempts(rows(conflict, first)).attempts.get(job)?.tokens).toBeNull();
    expect(foldLaneRewardAttempts(rows(first, conflict, later, first)).attempts.get(job)?.tokens).toBe(300);
    expect(foldLaneRewardAttempts(rows({ event: 'finish', job, tokens_total: 50 }, undated))
      .attempts.get(job)?.tokens).toBe(400);
  });

  it('scores merged attempts through the inspector using the trusted proposal', async () => {
    const proposal = { id: 'RQ-FAKE-M1', repo: '/fake/repo', status: 'applied' } as Proposal;
    const seen: unknown[] = [];
    const report = await readLaneReward({
      deps: deps({
        jobsText: read(rows(
          { event: 'finish', job: 'RQ-FAKE-M1', lane: 'lane-a', tokens_total: 2000 },
          { event: 'publish', job: 'RQ-FAKE-M1', lane: 'lane-a', url: URL(4) },
          { event: 'outcome', job: 'RQ-FAKE-M1', lane: 'lane-a', state: 'MERGED', ttm_s: 900, ts: '2026-10-31T05:00:00Z' },
        )),
        proposal: id => (id === 'RQ-FAKE-M1' ? proposal : null),
        score: input => {
          seen.push(input);
          return input.outcome.kind === 'merged' && input.outcome.proposal === proposal
            ? { state: 'scored', outcome: 'stable', rewardPerToken: 0.0025 }
            : { state: 'unknown', reason: 'no-authenticated-merge' };
        },
      }),
    });
    expect(seen).toHaveLength(1);
    expect(report.lanes[0]).toMatchObject({ attempts: 1, scored: 1, unscored: 0,
      meanReward: 0.0025, outcomes: { published: 0, stable: 1, reverted: 0 } });
  });

  it('accounts cost per verified result: measured tokens ÷ stable merges, unknown when unmeasured', async () => {
    const proposal = { id: 'RQ-FAKE-C1', repo: '/fake/repo', status: 'applied' } as Proposal;
    const report = await readLaneReward({
      deps: deps({
        jobsText: read(rows(
          // lane-a: one verified merge (2000 tok) + one failed attempt (500 tok) → all spend counts.
          { event: 'finish', job: 'RQ-FAKE-C1', lane: 'lane-a', tokens_total: 2000 },
          { event: 'outcome', job: 'RQ-FAKE-C1', lane: 'lane-a', state: 'MERGED', ts: '2026-10-31T04:00:00Z' },
          { event: 'finish', job: 'RQ-FAKE-C2', lane: 'lane-a', tokens_total: 500 },
          { event: 'outcome', job: 'RQ-FAKE-C2', lane: 'lane-a', state: 'CLOSED', ts: '2026-10-31T05:00:00Z' },
          // lane-b: measured spend, no verified result → cost unknown, not zero.
          { event: 'finish', job: 'RQ-FAKE-C3', lane: 'lane-b', tokens_total: 300 },
          // lane-c: a merge with no measured tokens is unscored (invalid-usage)
          // — no verified result and no measured spend.
          { event: 'finish', job: 'RQ-FAKE-C4', lane: 'lane-c' },
          { event: 'outcome', job: 'RQ-FAKE-C4', lane: 'lane-c', state: 'MERGED', ts: '2026-10-31T06:00:00Z' },
        )),
        proposal: id => (id === 'RQ-FAKE-C1' ? proposal : null),
        score: input => input.outcome.kind === 'merged'
          ? { state: 'scored', outcome: 'stable', rewardPerToken: 0.001 }
          : { state: 'scored', outcome: 'published', rewardPerToken: 0 },
      }),
    });
    expect(report).toMatchObject({ tokensMeasured: 2800, verifiedResults: 1, tokensPerVerifiedResult: 2800 });
    const laneA = report.lanes.find(lane => lane.lane === 'lane-a')!;
    expect(laneA).toMatchObject({ measured: 2, tokensMeasured: 2500, verifiedResults: 1,
      tokensPerVerifiedResult: 2500 });
    expect(report.lanes.find(lane => lane.lane === 'lane-b'))
      .toMatchObject({ measured: 1, tokensMeasured: 300, verifiedResults: 0, tokensPerVerifiedResult: null });
    expect(report.lanes.find(lane => lane.lane === 'lane-c'))
      .toMatchObject({ measured: 0, tokensMeasured: 0, verifiedResults: 0, tokensPerVerifiedResult: null,
        reasons: { 'invalid-usage': 1 } });
  });

  it('prints cost per verified result on each lane line and the header', async () => {
    home = mkdtempSync(join(tmpdir(), 'lane-reward-cost-'));
    const file = join(home, 'jobs.jsonl');
    writeFileSync(file, rows(
      { event: 'finish', job: 'RQ-FAKE-K1', lane: 'lane-a', tokens_total: 4000 },
    ));
    const proposal = { id: 'RQ-FAKE-K1', repo: '/fake/repo', status: 'applied' } as Proposal;
    const human = await run(['--jobs', file], {
      proposal: id => (id === 'RQ-FAKE-K1' ? proposal : null),
      score: input => input.outcome.kind === 'merged'
        ? { state: 'scored', outcome: 'stable', rewardPerToken: 0.001 }
        : { state: 'scored', outcome: 'published', rewardPerToken: 0 },
    });
    // No outcome row: measured spend, nothing verified — cost unknown, never zero.
    expect(human.out).toContain('cost/verified unknown');
    expect(human.out).toContain('lane-a: 1 attempts, 0 scored, 1 unscored, mean reward n/a, 4000 tok measured, 0 verified');
    const json = await run(['--jobs', file, '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ tokensMeasured: 4000, verifiedResults: 0,
      tokensPerVerifiedResult: null });
  });

  it('scores a closed attempt as published only with recorded publication evidence', async () => {
    const report = await readLaneReward({
      deps: deps({ jobsText: read(rows(
        { event: 'finish', job: 'RQ-FAKE-C5', lane: 'lane-a', tokens_total: 200 },
        { event: 'closed', job: 'RQ-FAKE-C5' },
        { event: 'finish', job: 'RQ-FAKE-C6', lane: 'lane-b', tokens_total: 300 },
        { event: 'publish', job: 'RQ-FAKE-C6', url: URL(6) },
        { event: 'closed', job: 'RQ-FAKE-C6' },
      )) }),
    });
    expect(report.lanes.find(lane => lane.lane === 'lane-a')).toMatchObject({
      scored: 0, unscored: 1, tokensMeasured: 200, meanReward: null,
      outcomes: { published: 0 }, reasons: { 'publication-unobserved': 1 },
    });
    expect(report.lanes.find(lane => lane.lane === 'lane-b')).toMatchObject({
      scored: 1, unscored: 0, tokensMeasured: 300, meanReward: 0, outcomes: { published: 1 },
    });
  });

  it('joins url-keyed outcome rows and lets the latest outcome win', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'finish', job: 'RQ-FAKE-U1', lane: 'lane-a', tokens_total: 100 },
      { event: 'publish', job: 'RQ-FAKE-U1', lane: 'lane-a', url: URL(5) },
      { event: 'publish', job: 'RQ-FAKE-U1', lane: 'lane-a', url: URL(5) },
      { event: 'outcome', url: URL(5), state: 'MERGED', ttm_s: 300, ts: '2026-10-31T07:00:00Z' },
      { event: 'finish', job: 'RQ-FAKE-T1', lane: 'lane-a', tokens_total: 100 },
      { event: 'outcome', job: 'RQ-FAKE-T1', state: 'MERGED', ts: '2026-10-31T07:00:00Z' },
      { event: 'outcome', job: 'RQ-FAKE-T1', state: 'CLOSED', ts: '2026-10-31T08:00:00Z' },
    ));
    expect(fold.attempts.get('RQ-FAKE-U1')).toMatchObject({ lane: 'lane-a', tokens: 100, outcome: 'merged' });
    expect(fold.attempts.get('RQ-FAKE-T1')?.outcome).toBe('closed');
  });

  it('withholds disputed terminal outcomes until a newer dated verdict arrives', async () => {
    const job = 'RQ-FAKE-TIE';
    const finish = { event: 'finish', job, lane: 'lane-a', tokens_total: 100, url: URL(8) };
    const merge = { event: 'merged', url: URL(8), mergedAt: '2026-10-31T08:00:00Z' };
    const close = { event: 'closed', job, closedAt: '2026-10-31T04:00:00-04:00' };
    const undated = { event: 'closed', job };
    const newer = { ...close, closedAt: '2026-10-31T09:00:00Z' };
    for (const [first, second] of [[merge, close], [close, merge]]) {
      const text = rows(finish, first!, second!, first!, undated);
      expect(foldLaneRewardAttempts(text).attempts.get(job)).toMatchObject({
        outcome: null, outcomeDisputed: true, outcomeTsMs: Date.parse(merge.mergedAt),
      });
      const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
      expect(report).toMatchObject({ scored: 0, unscored: 1, meanReward: null, tokensMeasured: 100 });
      expect(report.lanes[0]?.reasons).toEqual({ 'disputed-outcome': 1 });
    }
    const resolved = foldLaneRewardAttempts(rows(finish, merge, close, newer, merge, undated)).attempts.get(job);
    expect(resolved?.outcome).toBe('closed');
    expect(resolved?.outcomeDisputed).toBeUndefined();
    expect(foldLaneRewardAttempts(rows(finish, merge, merge)).attempts.get(job)?.outcome).toBe('merged');
  });

  it('withholds URL-only outcomes for contested PRs and honors explicit job IDs', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'publish', job: 'RQ-FAKE-A1', lane: 'lane-a', url: URL(5) },
      { event: 'publish', job: 'RQ-FAKE-B1', lane: 'lane-b', url: URL(5) },
      { event: 'publish', job: 'RQ-FAKE-A1', lane: 'lane-a', url: URL(5) },
      { event: 'outcome', job: 'RQ-FAKE-B1', url: URL(5), state: 'CLOSED', ts: '2026-10-31T07:00:00Z' },
      { event: 'outcome', url: URL(5), state: 'MERGED', ts: '2026-10-31T08:00:00Z' },
    ));
    expect(fold.attempts.get('RQ-FAKE-A1')).toMatchObject({ lane: 'lane-a', published: true, outcome: null });
    expect(fold.attempts.get('RQ-FAKE-B1')).toMatchObject({ lane: 'lane-b', published: true, outcome: 'closed' });
  });

  it('joins URL-only outcomes across GitHub repository casing and trailing slashes', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'publish', job: 'RQ-FAKE-A1', prUrl: 'https://github.com/Fake-Org/Fake-Repo/pull/5/' },
      { event: 'publish', job: 'RQ-FAKE-B1', url: URL(6) },
      { event: 'merged', pr_url: URL(5), html_url: 'https://github.com/Fake-Org/Fake-Repo/pull/5/' },
    ));
    expect(fold.attempts.get('RQ-FAKE-A1')?.outcome).toBe('merged');
    expect(fold.attempts.get('RQ-FAKE-B1')?.outcome).toBeNull();
  });

  it('counts every URL alias on a job receipt when checking competing PR claims', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'publish', job: 'RQ-FAKE-A1', url: URL(5) },
      { event: 'publish', job: 'RQ-FAKE-B1', url: URL(6), html_url: URL(5) },
      { event: 'merged', url: URL(5) },
    ));
    expect(fold.attempts.get('RQ-FAKE-A1')?.outcome).toBeNull();
    expect(fold.attempts.get('RQ-FAKE-B1')?.outcome).toBeNull();
  });

  it('withholds a URL-only outcome that names multiple PRs even for the same claimant', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'publish', job: 'RQ-FAKE-A1', url: URL(5) },
      { event: 'publish', job: 'RQ-FAKE-A1', url: URL(6) },
      { event: 'merged', url: URL(5), prUrl: URL(6) },
    ));
    expect(fold.attempts.get('RQ-FAKE-A1')?.outcome).toBeNull();
  });

  it('treats differently spelled claims on one GitHub PR as contested', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'publish', job: 'RQ-FAKE-A1', url: URL(5) },
      { event: 'publish', job: 'RQ-FAKE-B1', url: 'https://github.com/Fake-Org/Fake-Repo/pull/5/' },
      { event: 'merged', url: URL(5) },
    ));
    expect(fold.attempts.get('RQ-FAKE-A1')?.outcome).toBeNull();
    expect(fold.attempts.get('RQ-FAKE-B1')?.outcome).toBeNull();
  });

  it('excludes receipts marked as never launched from usage, attempts and PR claims', async () => {
    const job = 'RQ-FAKE-EXECUTED';
    const url = URL(7);
    const text = rows(
      { event: 'finish', job, lane: 'lane-a', tokens_total: 100, ts: '2026-10-31T09:00:00Z' },
      { event: 'publish', job, url },
      { event: 'finish', job, lane: 'lane-b', tokens_total: 900, launched: false, ts: '2026-10-31T10:00:00Z' },
      { event: 'finish', job: 'RQ-FAKE-UNLAUNCHED', lane: 'lane-b', url, tokens_total: 800, launched: false },
      { event: 'merged', url },
    );
    const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
    expect(report).toMatchObject({ source: 'healthy', attempts: 1, tokensMeasured: 100 });
    expect(report.lanes).toMatchObject([
      { lane: 'lane-a', attempts: 1, tokensMeasured: 100, reasons: { 'proposal-unavailable': 1 } },
    ]);
  });

  it('excludes batch wrappers and node-pool telemetry from measured attempts and PR claims', async () => {
    const job = 'RQ-FAKE-MEMBER';
    const url = URL(7);
    const text = rows(
      { event: 'batch_claim', job, batch: 'RQ-BATCH-FAKE' },
      { event: 'finish', job, lane: 'lane-a', tokens_total: 100 },
      { event: 'publish', job, url },
      { event: 'finish', job: 'RQ-BATCH-FAKE', lane: 'lane-a', tokens_total: 900, url },
      { schema: 'fleet.session-pool.v1', event: 'launch', id: 'session-fake', url },
      { schema: 'phm-node-runner.v1', event: 'finish', jobId: job, lane: 'node-lane', tokens_total: 800 },
      { event: 'merged', url },
    );
    const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
    expect(report).toMatchObject({ source: 'healthy', attempts: 1, tokensMeasured: 100 });
    expect(report.lanes).toMatchObject([
      { lane: 'lane-a', attempts: 1, tokensMeasured: 100, reasons: { 'proposal-unavailable': 1 } },
    ]);
  });

  it('uses batch member claim lanes when execution and outcome receipts lack a lane', async () => {
    const text = rows(
      { event: 'batch_claim', job: 'RQ-FAKE-PENDING', lane: 'lane-a' },
      { event: 'batch_claim', job: 'RQ-FAKE-RESOLVED', lane: 'lane-a' },
      { event: 'finish', job: 'RQ-FAKE-RESOLVED', tokens_total: 100 },
      { event: 'merged', job: 'RQ-FAKE-RESOLVED' },
      { event: 'batch_claim', job: 'RQ-FAKE-OVERRIDE', lane: 'lane-a' },
      { event: 'finish', job: 'RQ-FAKE-OVERRIDE', lane: 'lane-b', tokens_total: 200 },
      { event: 'batch_claim', job: 'RQ-BATCH-FAKE', lane: 'lane-a' },
    );
    const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
    expect(report).toMatchObject({ attempts: 3, tokensMeasured: 300 });
    expect(report.lanes).toMatchObject([
      { lane: 'lane-a', attempts: 2, measured: 1, tokensMeasured: 100,
        reasons: { unresolved: 1, 'proposal-unavailable': 1 } },
      { lane: 'lane-b', attempts: 1, measured: 1, tokensMeasured: 200 },
    ]);
  });

  it('reads alias timestamp fields and prefers mergedAt/closedAt on terminal rows', () => {
    const fold = foldLaneRewardAttempts(rows(
      { event: 'finish', job: 'RQ-FAKE-W1', lane: 'lane-a', tokens_total: 100 },
      // MERGED prefers mergedAt and CLOSED prefers closedAt over the row stamp.
      { event: 'outcome', job: 'RQ-FAKE-W1', state: 'MERGED', time: '2026-10-31T07:00:00Z', mergedAt: '2026-10-31T08:00:00Z' },
      { event: 'outcome', job: 'RQ-FAKE-W1', state: 'CLOSED', timestamp: '2026-10-31T07:30:00Z', closedAt: '2026-10-31T09:00:00Z' },
      // An alias-only stamp still orders: the later MERGED record beats the earlier CLOSED ts.
      { event: 'outcome', job: 'RQ-FAKE-W3', state: 'MERGED', recordedAt: '2026-10-31T10:00:00Z' },
      { event: 'outcome', job: 'RQ-FAKE-W3', state: 'CLOSED', ts: '2026-10-31T09:00:00Z' },
    ));
    expect(fold.attempts.get('RQ-FAKE-W1')?.outcome).toBe('closed');
    expect(fold.attempts.get('RQ-FAKE-W3')?.outcome).toBe('merged');
  });

  it.each([false, true])('withholds conflicting terminal receipts (reverse order: %s)', async reverse => {
    const job = 'RQ-FAKE-CONFLICT';
    const at = '2026-10-31T08:00:00Z';
    const merged = { event: 'merged', job, mergedAt: at };
    const closed = { event: 'closed', url: URL(40), closedAt: at };
    const first = reverse ? closed : merged;
    const second = reverse ? merged : closed;
    const text = rows(
      { event: 'finish', job, lane: 'lane-a', tokens_total: 100 },
      { event: 'publish', job, url: URL(40) },
      first, second, first,
      { event: 'merged', job },
    );
    expect(foldLaneRewardAttempts(text).attempts.get(job))
      .toMatchObject({ published: true, outcome: null, outcomeDisputed: true });
    const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
    expect(report).toMatchObject({
      tokensMeasured: 100, scored: 0, meanReward: null,
      lanes: [{ unscored: 1, reasons: { 'disputed-outcome': 1 } }],
    });
    const newer = { ...closed, closedAt: '2026-10-31T09:00:00Z' };
    const resolved = await readLaneReward({ deps: deps({ jobsText: read(text + rows(newer, first)) }) });
    expect(resolved).toMatchObject({ scored: 1, lanes: [{ outcomes: { published: 1 } }] });
  });

  it('resolves terminal evidence behind generic lifecycle fields', () => {
    const text = rows(
      { job: 'RQ-FAKE-P1', event: 'publish', state: 'PUBLISHED', outcome: 'MERGED', mergedAt: '2026-10-31T08:00:00Z' },
      { job: 'RQ-FAKE-P1', event: 'outcome', status: 'completed', conclusion: 'CLOSED', closedAt: '2026-11-01T08:00:00Z' },
      { job: 'RQ-FAKE-P2', event: 'closed', status: 'completed' },
      { job: 'RQ-FAKE-P3', state: 'completed', outcome: 'PUBLISHED' },
    );
    const fold = foldLaneRewardAttempts(text, NOW);
    expect(fold.attempts.get('RQ-FAKE-P1')).toMatchObject({ published: true, outcome: 'merged' });
    expect(fold.attempts.get('RQ-FAKE-P2')?.outcome).toBe('closed');
    expect(fold.attempts.get('RQ-FAKE-P3')).toMatchObject({ published: true, outcome: null });
    expect(foldLaneRewardAttempts(text).attempts.get('RQ-FAKE-P1')?.outcome).toBe('closed');
  });

  it('wires the real inspector by default and reports degraded sources', async () => {
    expect(defaultLaneRewardDeps.score).toBe(inspectOneAskReward);
    expect(defaultLaneRewardDeps.score({ outcome: { kind: 'published' }, tokens: 10, weight: 1, nowMs: NOW }))
      .toEqual({ state: 'scored', outcome: 'published', rewardPerToken: 0 });
    const text = rows({ event: 'finish', job: 'RQ-FAKE-D1', lane: 'lane-a', tokens_total: 50 },
      { event: 'publish', job: 'RQ-FAKE-D1', lane: 'lane-a', url: URL(6) }) + 'not json\n[1]\n';
    const report = await readLaneReward({ deps: deps({ jobsText: read(text) }) });
    expect(report).toMatchObject({ source: 'degraded', attempts: 1, scored: 1 });
  });

  it('reads a ledger file through --jobs and prints one line per lane', async () => {
    home = mkdtempSync(join(tmpdir(), 'lane-reward-'));
    const file = join(home, 'jobs.jsonl');
    writeFileSync(file, rows(
      { event: 'finish', job: 'RQ-FAKE-F1', lane: 'lane-a', tokens_total: 640 },
      { event: 'publish', job: 'RQ-FAKE-F1', lane: 'lane-a', url: URL(7) },
      { event: 'finish', job: 'RQ-FAKE-F2', lane: 'lane-b', tokens_total: 320 },
      { event: 'outcome', job: 'RQ-FAKE-F2', lane: 'lane-b', state: 'CLOSED', ttm_s: 40, ts: '2026-10-31T09:00:00Z' },
    ));
    const human = await run(['--jobs', file]);
    expect(human).toMatchObject({ code: 0, err: '' });
    expect(human.out).toContain('fleet lane-reward: 2 attempts, 1 scored, 1 unscored, mean reward 0.000000');
    expect(human.out).toContain('lane-a: 1 attempts, 1 scored, 0 unscored, mean reward 0.000000');
    expect(human.out).toContain('lane-b: 1 attempts, 0 scored, 1 unscored, mean reward n/a');
    const json = await run(['--jobs', file, '--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ schema: 'fleet.lane-reward.v1',
      lanes: [{ lane: 'lane-a' }, { lane: 'lane-b', reasons: { 'publication-unobserved': 1 } }] });
  });

  it('reads the newest bounded tail of an oversized ledger, never the stale head', async () => {
    home = mkdtempSync(join(tmpdir(), 'lane-reward-tail-'));
    const file = join(home, 'jobs.jsonl');
    // Append-only ledger larger than the 16 MiB tail window: the head sentinel
    // must fall outside the window and the newest row must still be seen.
    const limit = 16 * 1024 * 1024;
    writeFileSync(file, 'HEAD-SENTINEL\n' + 'A'.repeat(limit) + '\n' + rows(
      { event: 'finish', job: 'RQ-FAKE-T9', lane: 'lane-z', tokens_total: 42 },
    ));
    const raw = await defaultLaneRewardDeps.jobsText(file);
    expect(raw).not.toBeNull();
    const ledger = typeof raw === 'string' ? { text: raw, truncated: false } : raw!;
    expect(ledger.truncated).toBe(true);
    expect(ledger.text).toContain('RQ-FAKE-T9');
    expect(ledger.text).not.toContain('HEAD-SENTINEL');
    expect(ledger.text).not.toContain('AAAA');
    const report = await readLaneReward({ jobsPath: file });
    expect(report).toMatchObject({ truncated: true, attempts: 1 });
    expect(report.lanes.map(lane => lane.lane)).toEqual(['lane-z']);
  });

  it('marks a small ledger read as not truncated and surfaces the flag', async () => {
    home = mkdtempSync(join(tmpdir(), 'lane-reward-small-'));
    const file = join(home, 'jobs.jsonl');
    writeFileSync(file, rows(
      { event: 'finish', job: 'RQ-FAKE-S1', lane: 'lane-a', tokens_total: 10 },
      { event: 'publish', job: 'RQ-FAKE-S1', lane: 'lane-a', url: URL(8) },
    ));
    const raw = await defaultLaneRewardDeps.jobsText(file);
    const ledger = typeof raw === 'string' ? { text: raw, truncated: false } : raw!;
    expect(ledger.truncated).toBe(false);
    const report = await readLaneReward({
      deps: deps({ jobsText: async () => ({ text: rows(
        { event: 'finish', job: 'RQ-FAKE-S2', lane: 'lane-a', tokens_total: 10 },
      ), truncated: true }) }),
    });
    expect(report.truncated).toBe(true);
    const human = await run(['--jobs', file]);
    expect(human.out).not.toContain('truncated');
  });

  it('reports a missing ledger and rejects bad arguments', async () => {
    const json = await run(['--jobs', '/nonexistent/fake-jobs.jsonl', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({ source: 'missing', lanes: [] });
    const human = await run(['--jobs', '/nonexistent/fake-jobs.jsonl']);
    expect(human).toMatchObject({ code: 1, out: '', err: 'error: jobs ledger unavailable\n' });
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: phm fleet lane-reward');
    expect(help.out).toContain('Observation only');
    for (const args of [['--bogus'], ['--jobs'], ['--jobs', '--json'], ['--jobs', 'a', '--jobs', 'b']])
      expect((await run(args)).code).toBe(2);
  });
});
