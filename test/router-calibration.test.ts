import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { calibrateRouting, calibrationMarkdown, readCalibration } from '../src/core/routing/calibration.js';
import { cmdRouterCalibration } from '../src/cli/router-calibration.js';
import type { RewardSignalV1 } from '../src/core/metrics/reward-signal.js';

const jobsPath = 'test/fixtures/calibration/jobs.jsonl';
const exportPath = 'test/fixtures/calibration/posthog.json';
const jobs = readFileSync(jobsPath, 'utf8');
const row = (value: object): string => JSON.stringify(value) + '\n';

describe('router calibration', () => {
  it('joins ledger and PostHog by job, and scores only resolved matched predictions', () => {
    const report = readCalibration(jobsPath, exportPath);
    expect(report.unmatchedPosthogRuns).toBe(1);
    expect(report.arms[0]).toMatchObject({ arm: 'codex', jobs: 2, resolved: 2,
      mergeRate: { actual: 0.5, paired: 2 },
      tokens: { predicted: 200, actual: 180, paired: 2 },
      wallTimeMs: { predicted: 2500, actual: 2500, paired: 2 } });
    expect(report.arms[0]!.mergeRate.predicted).toBeCloseTo(0.6);
    expect(report.arms[0]!.brier).toBeCloseTo(0.1);
    expect(report.arms[1]).toMatchObject({ arm: 'other', jobs: 1, resolved: 0,
      brier: null, mergeRate: { predicted: null, actual: null, paired: 0 } });
    expect(calibrationMarkdown(report)).toContain('| codex | 2 | 2 | 0.6 / 0.5 (2) | 0.1 | 200 / 180 (2) | 2500 / 2500 (2) | 0.5 |');
  });
  it('works without the export and only averages matched measurements', () => {
    const report = calibrateRouting(jobs);
    expect(report.arms[0]!.tokens).toEqual({ predicted: 300, actual: 240, paired: 1 });
    expect(report.unmatchedPosthogRuns).toBe(0);
  });
  it('counts conflicting PostHog job IDs as unmatched and keeps unambiguous rows', () => {
    const ledger = row({ event: 'launch', job: 'RQ-A', lane: 'codex', predicted_tokens: 120 }) +
      row({ event: 'launch', job: 'RQ-B', lane: 'claude', predicted_tokens: 220 }) +
      row({ event: 'launch', job: 'RQ-C', lane: 'codex', predicted_tokens: 140 });
    const report = calibrateRouting(ledger, JSON.stringify({ results: [
      { jobId: 'RQ-A', job_id: 'RQ-B', total_tokens: 999 },
      { properties: { jobId: 'RQ-B', job_id: 'RQ-MISSING', total_tokens: 888 } },
      { properties: { jobId: 'RQ-A', job_id: 'RQ-A', total_tokens: 100 } },
      { jobId: '', job_id: 'RQ-C', total_tokens: 130 },
    ] }));

    expect(report.unmatchedPosthogRuns).toBe(2);
    expect(report.arms).toMatchObject([
      { arm: 'claude', tokens: { predicted: null, actual: null, paired: 0 } },
      { arm: 'codex', tokens: { predicted: 130, actual: 115, paired: 2 } },
    ]);
  });
  it('calibrates dispatcher measurements against a reconciled merge in the jobs ledger', () => {
    const report = calibrateRouting(
      row({ event: 'launch', job: 'RQ-A', lane: 'codex', ts: '2026-01-01T00:00:00+0000' }) +
      row({ event: 'finish', job: 'RQ-A', lane: 'codex', ts: '2026-01-01T00:00:03+0000',
        wall_s: 2.5, tokens_total: 240 }) +
      row({ event: 'publish', jobId: 'RQ-A', outcome: 'MERGED', source: 'metrics-outcomes-reconciler' }) +
      row({ event: 'launch', job: 'RQ-B', lane: 'codex', ts: '2026-01-01T00:00:00+0000',
        predicted_wall_time_ms: 2000 }) +
      row({ event: 'finish', job: 'RQ-B', ts: '2026-01-01T00:00:02+0000' }) +
      row({ event: 'publish', jobId: 'RQ-B', outcome: 'MERGED' }) +
      row({ event: 'launch', job: 'RQ-C', lane: 'codex' }) +
      row({ jobId: 'RQ-C', outcome: 'CLOSED' }) +
      row({ event: 'launch', job: 'RQ-BATCH-A', lane: 'codex' }) +
      row({ event: 'launch', job: 'node-attempt', jobId: 'RQ-A', schema: 'fleet.session-pool.v1' }),
      JSON.stringify([{ job_id: 'RQ-A', predicted_merge_rate: 0.8, predicted_tokens: 300,
        predicted_wall_time_ms: 2000 }]),
    );
    expect(report.arms).toMatchObject([{ arm: 'codex', jobs: 3, resolved: 2, observedMergeRate: 0.5,
      mergeRate: { predicted: 0.8, actual: 1, paired: 1 },
      tokens: { predicted: 300, actual: 240, paired: 1 },
      wallTimeMs: { predicted: 2000, actual: 2250, paired: 2 } }]);
    expect(report.unmatchedPosthogRuns).toBe(0);
  });
  it('rejects ambiguous, malformed, contradictory and invalid evidence', () => {
    expect(() => calibrateRouting(jobs + row({ event: 'launch', job_id: 'TEST-job-1', arm: 'codex' }))).toThrow('Duplicate launch');
    expect(() => calibrateRouting(jobs + row({ event: 'outcome', job_id: 'TEST-job-1', outcome: 'closed' }))).toThrow('Conflicting merged');
    expect(() => calibrateRouting(jobs + '{')).toThrow('Invalid JSON');
    expect(() => calibrateRouting(row({ event: 'unexpected', id: 'TEST-a' }))).toThrow('No recognized dispatch events');
    expect(() => calibrateRouting(row({ event: 'finish', job_id: 'TEST-missing' }))).toThrow('no matching launch');
    expect(() => calibrateRouting(row({ event: 'launch', job_id: 'TEST-bad', arm: 'a', predicted_merge_rate: 1.2 }))).toThrow('Invalid');
    expect(() => calibrateRouting(jobs, JSON.stringify([{ job_id: 'TEST-job-2', total_tokens: 999 }]))).toThrow('Conflicting tokens');
    expect(() => calibrateRouting(jobs, '{}')).toThrow('PostHog export');
  });
  it('finds terminal verdicts behind nonterminal aliases on outcome receipts', () => {
    const launch = (job: string) => row({ event: 'launch', job, lane: 'codex', predicted_merge_rate: 0.8 });
    const ledger = launch('RQ-MERGED') + launch('RQ-CLOSED') + launch('RQ-PUBLISH') +
      row({ jobId: 'RQ-MERGED', phase: 'PUBLISHED', outcome: 'MERGED' }) +
      row({ jobId: 'RQ-CLOSED', event: 'publish', phase: 'OPEN', outcome: 'CLOSED', source: 'metrics-outcomes-reconciler' }) +
      row({ jobId: 'RQ-PUBLISH', event: 'publish', phase: 'PUBLISHED', outcome: 'MERGED' });
    expect(calibrateRouting(ledger).arms).toMatchObject([
      { arm: 'codex', jobs: 3, resolved: 2, observedMergeRate: 0.5, mergeRate: { actual: 0.5, paired: 2 } },
    ]);
    expect(() => calibrateRouting(launch('RQ-CONFLICT') +
      row({ jobId: 'RQ-CONFLICT', phase: 'MERGED', outcome: 'CLOSED' }))).toThrow('Conflicting merged verdicts');
  });
  it('excludes dispatcher receipts for work that never launched', () => {
    const skipped = row({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-SKIP', lane: 'codex', launched: false });
    const exportJson = JSON.stringify([{ job_id: 'RQ-SKIP', total_tokens: 10 }]);
    expect(calibrateRouting(skipped, exportJson)).toMatchObject({ arms: [], unmatchedPosthogRuns: 1 });

    const launch = row({ event: 'launch', job: 'RQ-RUN', lane: 'codex', predicted_tokens: 120 });
    const declined = row({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-RUN', launched: false, tokens_total: 0 });
    const finish = row({ event: 'finish', job: 'RQ-RUN', tokens_total: 100 });
    expect(calibrateRouting(skipped + declined + launch + finish).arms).toMatchObject([
      { arm: 'codex', jobs: 1, resolved: 0, tokens: { predicted: 120, actual: 100, paired: 1 } },
    ]);
  });
  it.each([
    { event: 'closed', phase: 'MERGED' },
    { event: 'closed', phase: 'OPEN', merged: true },
    { event: 'merged', result: 'failed' },
    { event: 'outcome', merged: false, phase: 'MERGED' },
    { event: 'result', merged: false, phase: 'MERGED' },
    { type: 'resolved', outcome: 'REJECTED', phase: 'MERGED' },
    { event: 'outcome', merged: true, phase: 'CLOSED' },
    { event: 'merged', merged: false },
    { event: 'publish', source: 'metrics-outcomes-reconciler', merged: false, outcome: 'MERGED' },
    { event: 'outcome', outcome: 'rejected', phase: 'MERGED' },
    { event: 'outcome', merged: true, outcome: 'rejected', phase: 'MERGED' },
    { event: 'result', merged: true, status: 'failed' },
    { type: 'resolved', outcome: 'pending', result: 'rejected', status: 'merged' },
  ])('rejects a receipt with contradictory merge verdicts (%j)', (receipt) => {
    const launch = row({ event: 'launch', job: 'RQ-CONFLICT', lane: 'codex', predicted_merge_rate: 0.8 });
    expect(() => calibrateRouting(launch + row({ job: 'RQ-CONFLICT', ...receipt })))
      .toThrow('Conflicting merged verdicts on a job receipt');
  });
  it.each([
    { event: 'closed', phase: 'OPEN' },
    { kind: 'closed', status: 'PUBLISHED', result: 'pending' },
    { event: 'result', merged: false },
    { type: 'resolved', result: 'FAILED' },
    { kind: 'resolution', status: 'not_merged' },
    { event: 'outcome', outcome: 'pending', result: 'failed' },
    { event: 'outcome', merged: false, outcome: 'rejected', status: 'failed' },
  ])('scores explicit negative verdicts in outcome event aliases (%j)', (receipt) => {
    const launch = row({ event: 'launch', job: 'RQ-VERDICT', lane: 'codex', predicted_merge_rate: 0.5 });
    const report = calibrateRouting(launch + row({ job: 'RQ-VERDICT', ...receipt }));
    expect(report.arms).toMatchObject([{
      arm: 'codex', resolved: 1, observedMergeRate: 0,
      mergeRate: { predicted: 0.5, actual: 0, paired: 1 }, brier: 0.25,
    }]);
  });
  it('accepts corroborating verdicts and ignores false merge flags on nonterminal publishes', () => {
    const launch = (job: string) => row({ event: 'launch', job, lane: 'codex', predicted_merge_rate: 0.8 });
    const ledger = launch('RQ-MERGED') + launch('RQ-CLOSED') + launch('RQ-PENDING') +
      row({ job: 'RQ-MERGED', event: 'outcome', phase: 'MERGED', merged: true }) +
      row({ job: 'RQ-CLOSED', event: 'outcome', phase: 'CLOSED', merged: false }) +
      row({ job: 'RQ-PENDING', event: 'publish', phase: 'PUBLISHED', merged: false });
    expect(calibrateRouting(ledger).arms).toMatchObject([
      { arm: 'codex', jobs: 3, resolved: 2, mergeRate: { actual: 0.5, paired: 2 } },
    ]);
  });
  it('counts a replayed timestamped launch once and rejects ambiguous duplicate launches', () => {
    const launch = { event: 'launch', job: 'RQ-REPLAY', lane: 'codex',
      ts: '2026-01-01T00:00:00Z', predicted_wall_time_ms: 2000 };
    const finish = row({ event: 'finish', job: launch.job, ts: '2026-01-01T00:00:02Z' });
    const merged = row({ job: launch.job, outcome: 'MERGED' });
    const ledger = row(launch) + finish + merged;
    const replay = row({ job: launch.job, event: launch.event, lane: launch.lane,
      ts: launch.ts, predicted_wall_time_ms: launch.predicted_wall_time_ms });

    expect(calibrateRouting(ledger + replay)).toEqual(calibrateRouting(ledger));
    expect(calibrateRouting(ledger + replay).arms).toMatchObject([
      { arm: 'codex', jobs: 1, resolved: 1, wallTimeMs: { predicted: 2000, actual: 2000, paired: 1 } },
    ]);
    expect(() => calibrateRouting(ledger + row({ ...launch, lane: 'other' }))).toThrow('Duplicate launch');
    expect(() => calibrateRouting(ledger + row({ ...launch, ts: '2026-01-01T00:00:03Z' }))).toThrow('Duplicate launch');
    const undated = row({ ...launch, ts: undefined });
    expect(() => calibrateRouting(undated + undated)).toThrow('Duplicate launch');
  });
  it('calibrates a batch member from its claim and reconciled verdict', () => {
    const report = calibrateRouting(
      row({ event: 'batch_claim', job: 'RQ-MEMBER', batch: 'RQ-BATCH-A',
        lane: 'codex', lane_hint: 'other', ts: '2026-01-01T00:00:00Z' }) +
      row({ event: 'launch', job: 'RQ-BATCH-A', lane: 'codex' }) +
      row({ event: 'finish', job: 'RQ-MEMBER', ts: '2026-01-01T00:00:03Z' }) +
      row({ event: 'publish', jobId: 'RQ-MEMBER', outcome: 'MERGED', source: 'metrics-outcomes-reconciler' }),
      JSON.stringify([{ job_id: 'RQ-MEMBER', predicted_merge_rate: 0.8, predicted_wall_time_ms: 3000 }]),
    );
    expect(report.unmatchedPosthogRuns).toBe(0);
    expect(report.arms).toMatchObject([{ arm: 'codex', jobs: 1, resolved: 1,
      mergeRate: { actual: 1, paired: 1 }, wallTimeMs: { actual: null, paired: 0 } }]);
  });
  it('uses a standalone launch after a batch claim and withholds ambiguous batch lanes', () => {
    const report = calibrateRouting(
      row({ event: 'batch_claim', job: 'RQ-SOLO', lane: 'other' }) +
      row({ event: 'launch', job: 'RQ-SOLO', lane: 'codex' }) +
      row({ event: 'batch_claim', job: 'RQ-AMBIGUOUS', lane: 'other' }) +
      row({ event: 'batch_claim', job: 'RQ-AMBIGUOUS', lane: 'codex' }) +
      row({ jobId: 'RQ-AMBIGUOUS', outcome: 'CLOSED' }) +
      row({ event: 'batch_claim', job: 'RQ-NO-LANE', lane_hint: 'other' }),
    );
    expect(report.arms).toMatchObject([
      { arm: 'codex', jobs: 1, resolved: 0 },
      { arm: 'unknown', jobs: 2, resolved: 1 },
    ]);
  });
  it('does not treat publish or an unknown outcome as a negative merge', () => {
    const report = calibrateRouting(row({ event: 'launch', id: 'TEST-a', arm: 'a', predicted_merge_rate: 0.5 }) +
      row({ event: 'publish', id: 'TEST-a', status: 'published' }) + row({ event: 'outcome', id: 'TEST-a', outcome: 'pending' }));
    expect(report.arms[0]).toMatchObject({ resolved: 0, observedMergeRate: null, brier: null });
  });
  it.each([
    ['2026-01-01T00:00:00Z', undefined, 2000],
    ['2026-01-01T00:00:01Z', undefined, null],
    ['2026-01-01T00:00:02Z', undefined, null],
    ['2026-01-01T00:00:03Z', undefined, null],
    ['2026-01-01T00:00:04Z', undefined, 2000],
    [undefined, undefined, null],
    ['invalid', undefined, null],
    ['2026-01-01T00:00:02Z', 1500, 1500],
  ])('calibrates wall time with claim time %s and explicit duration %s', (claimTime, duration, actual) => {
    const report = calibrateRouting(
      row({ event: 'launch', job: 'RQ-MEMBER', lane: 'codex',
        ts: '2026-01-01T00:00:01Z', predicted_wall_time_ms: 2000 }) +
      row({ event: 'finish', job: 'RQ-MEMBER', ts: '2026-01-01T00:00:03Z', wall_time_ms: duration }) +
      row({ job: 'RQ-MEMBER', outcome: 'MERGED' }) +
      row({ event: 'batch_claim', job: 'RQ-MEMBER', ts: claimTime }),
    );
    expect(report.arms).toMatchObject([{ arm: 'codex', resolved: 1,
      wallTimeMs: { actual, paired: actual === null ? 0 : 1 } }]);
  });
  it.each([
    [{ ts: '2026-01-01T00:00:00Z' }, undefined, 2000],
    [{ ts: '2026-01-01T00:00:01Z' }, undefined, 2000],
    [{ ts: '2026-01-01T00:00:02Z' }, undefined, null],
    [{ ts: '2026-01-01T00:00:03Z' }, undefined, null],
    [{ ts: '2026-01-01T00:00:04Z' }, undefined, 2000],
    [{}, undefined, null],
    [{ ts: 'invalid' }, undefined, null],
    [{ ts: '2026-01-01T00:00:00Z', at: '2026-01-01T00:00:02Z' }, undefined, null],
    [{ launched: false }, undefined, 2000],
    [{ launch_dedupe: false }, undefined, 2000],
    [{ ts: '2026-01-01T00:00:02Z' }, 1500, 1500],
  ])('uses launch reservation evidence %j with explicit duration %s', (reservation, duration, actual) => {
    const report = calibrateRouting(
      row({ event: 'launch', job: 'RQ-SOLO', lane: 'codex',
        ts: '2026-01-01T00:00:01Z', predicted_wall_time_ms: 2000 }) +
      row({ event: 'finish', job: 'RQ-SOLO', ts: '2026-01-01T00:00:03Z', wall_time_ms: duration }) +
      row({ job: 'RQ-SOLO', outcome: 'MERGED' }) +
      row({ event: 'claim', job: 'RQ-SOLO', launch_dedupe: true, ...reservation }) +
      row({ event: 'claim', job: 'RQ-RESERVED-ONLY', launch_dedupe: true }),
    );
    expect(report.arms).toMatchObject([{ arm: 'codex', jobs: 1, resolved: 1,
      wallTimeMs: { actual, paired: actual === null ? 0 : 1 } }]);
  });
  it.each([false, true])('keeps an unlabeled standalone launch out of the batch arm (claim last: %s)', (claimLast) => {
    const claim = row({ event: 'batch_claim', job: 'RQ-FALLBACK', lane: 'codex', ts: '2026-01-01T00:00:00Z' });
    const launch = row({ event: 'launch', job: 'RQ-FALLBACK', lane: 'unknown',
      ts: '2026-01-01T00:00:01Z', predicted_merge_rate: 0.8 });
    const verdict = row({ jobId: 'RQ-FALLBACK', outcome: 'MERGED' });
    const report = calibrateRouting((claimLast ? launch + claim : claim + launch) + verdict);
    expect(report.arms).toMatchObject([
      { arm: 'unknown', jobs: 1, resolved: 1, mergeRate: { actual: 1, paired: 1 } },
    ]);
  });
  it('skips unknown arm aliases and groups launches with no arm evidence as unknown', () => {
    const report = calibrateRouting(
      row({ event: 'launch', job: 'RQ-SOLO', arm: ' Unknown ', lane: 'codex' }) +
      row({ event: 'batch_claim', job: 'RQ-MEMBER', lane: 'UNKNOWN', pool: 'codex' }) +
      row({ event: 'launch', job: 'RQ-NO-ARM' }),
    );
    expect(report.arms).toMatchObject([
      { arm: 'codex', jobs: 2 },
      { arm: 'unknown', jobs: 1, observedMergeRate: null },
    ]);
  });
  it.each([false, true])('uses dispatch arms independently of reward pools (rewards first: %s)', (rewardsFirst) => {
    const dispatches = row({ event: 'launch', job: 'RQ-SOLO', lane: 'codex', predicted_merge_rate: 0.8 }) +
      row({ job: 'RQ-SOLO', outcome: 'MERGED' }) +
      row({ event: 'launch', job: 'RQ-UNLABELED' }) +
      row({ event: 'batch_claim', job: 'RQ-MEMBER', lane: 'codex' }) +
      row({ event: 'batch_claim', job: 'RQ-AMBIGUOUS', lane: 'codex' }) +
      row({ event: 'batch_claim', job: 'RQ-AMBIGUOUS', lane: 'other' });
    const rewards = ['RQ-SOLO', 'RQ-UNLABELED', 'RQ-MEMBER', 'RQ-AMBIGUOUS', 'RQ-REWARD-ONLY'].map((jobId) => row({
      v: 1, jobId, pool: 'other', repo: null, merged: false,
      dispatchedAt: '2026-01-01T00:00:00.000Z', recordedAt: '2026-01-01T00:01:00.000Z',
      mergedAt: null, timeToMergeMs: null, ciWallMs: null,
      cost: { pool: null, pctUsedStart: null, pctUsedEnd: null, pctUsedDelta: null, costUsd: null },
    } satisfies RewardSignalV1)).join('');
    const report = calibrateRouting(rewardsFirst ? rewards + dispatches : dispatches + rewards);
    expect(report.arms).toMatchObject([
      { arm: 'codex', jobs: 2, resolved: 2, mergeRate: { actual: 0, paired: 1 } },
      { arm: 'other', jobs: 1, resolved: 1 },
      { arm: 'unknown', jobs: 2, resolved: 2 },
    ]);
  });
  it('rejects reverse time and escapes markdown arm names', () => {
    expect(() => calibrateRouting(row({ event: 'launch', id: 'TEST-a', arm: 'a', timestamp: '2026-01-02T00:00:00Z' }) +
      row({ event: 'finish', id: 'TEST-a', timestamp: '2026-01-01T00:00:00Z' }))).toThrow('Finish precedes');
    const report = calibrateRouting(row({ event: 'launch', id: 'TEST-a', arm: 'a|b\nc' }));
    expect(calibrationMarkdown(report)).toContain('| a b c |');
  });
  it('handles CLI output, help, usage errors and invalid files', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdRouterCalibration(['--jobs', jobsPath, '--posthog', exportPath, '--json'])).toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).arms[0].arm).toBe('codex');
      expect(await cmdRouterCalibration(['--jobs', jobsPath])).toBe(0);
      expect(log.mock.calls.at(-1)?.[0]).toContain('# Router calibration');
      expect(await cmdRouterCalibration(['--help'])).toBe(0);
      expect(await cmdRouterCalibration(['--jobs'])).toBe(2);
      expect(await cmdRouterCalibration(['--jobs', jobsPath, '--bad'])).toBe(2);
      expect(await cmdRouterCalibration(['--jobs', 'TEST-missing'])).toBe(1);
      expect(error.mock.calls.at(-1)?.[0]).toBe('error: Could not read input file');
    } finally { log.mockRestore(); error.mockRestore(); }
  });
});
