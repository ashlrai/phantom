/** Inert fixtures only. No provider calls, native profiles or credentials. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTelemetry } from '../src/core/metrics/telemetry.js';
import { rewardSignalPath, writeRewardSignals } from '../src/core/metrics/reward-signal.js';
import {
  planJobEmissions, syncTelemetryEventsFromLedgers, telemetryFeedMarkerPath, telemetryFeedOutcome,
} from '../src/core/metrics/telemetry-feed.js';
import type { RouterOutcome } from '../src/core/router/outcomes.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const T0 = '2026-10-28T14:00:00.000Z'; // dispatch
const T1 = '2026-10-28T15:00:00.000Z'; // finish
const T2 = '2026-10-28T16:00:00.000Z'; // merge/close

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const launch = (job: string, lane = 'devin', ts = T0) =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane, tier: 'work', ts });
const claim = (job: string, lane = 'devin', ts = T0) =>
  line({ event: 'claim', job, repo: 'ashlrai/phantom', lane, tier: 'mid', ts });
const finish = (job: string, extra: Record<string, unknown> = {}, ts = T1) =>
  line({
    event: 'finish', job, lane: 'devin', wall_s: 600, exit_code: 0, empty: false,
    diff_files: 3, tokens_in: 1200, tokens_out: 300, tokens_cache_read: 40,
    cost_usd: 0.42, ts, ...extra,
  });
const merged = (job: string, n: number, at = T2, ts = '2026-10-28T16:01:00.000Z') =>
  line({ event: 'outcome', job, state: 'MERGED', url: `https://github.com/ashlrai/phantom/pull/${n}`, mergedAt: at, ts });
const closed = (job: string, n: number, ts = T2) =>
  line({ event: 'outcome', job, state: 'CLOSED', url: `https://github.com/ashlrai/phantom/pull/${n}`, closedAt: ts, ts });
const noop = (job: string, ts = T2) =>
  line({ event: 'outcome', job, state: 'DONE-NOOP', reason: 'already-merged', ts });

let directory: string;
let savedAshlrHome: string | undefined;

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'telemetry-feed-')));
  savedAshlrHome = process.env['ASHLR_HOME'];
  process.env['ASHLR_HOME'] = join(directory, 'home');
  mkdirSync(join(directory, 'home', 'metrics'), { recursive: true });
});
afterEach(() => {
  if (savedAshlrHome === undefined) delete process.env['ASHLR_HOME'];
  else process.env['ASHLR_HOME'] = savedAshlrHome;
  rmSync(directory, { recursive: true, force: true });
});

const events = () => readTelemetry();
const markerRows = () => readFileSync(telemetryFeedMarkerPath(), 'utf8').trim().split('\n').filter(Boolean).length;

describe('syncTelemetryEventsFromLedgers', () => {
  it('emits session, usage, ended and pr.merged events for a merged job', async () => {
    const jobsText = [launch('RQ-A'), finish('RQ-A'), merged('RQ-A', 101)].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.state).toBe('ok');
    expect(result.emitted).toEqual({ started: 1, usage: 1, ended: 1, merged: 1, reverted: 0 });

    const evs = events().filter((e) => e.sessionId === 'RQ-A');
    expect(evs.map((e) => e.kind).sort()).toEqual(['pr.merged', 'session.ended', 'session.started', 'usage']);
    const started = evs.find((e) => e.kind === 'session.started');
    const ended = evs.find((e) => e.kind === 'session.ended');
    const usage = evs.find((e) => e.kind === 'usage');
    const prMerged = evs.find((e) => e.kind === 'pr.merged');
    expect(started).toMatchObject({ agent: 'devin', ts: T0 });
    expect(ended).toMatchObject({ outcome: 'success', wallMs: 2 * 3_600_000 });
    expect(usage).toMatchObject({ inputTokens: 1200, outputTokens: 300, cachedTokens: 40, costUsd: 0.42, wallMs: 600_000 });
    expect(prMerged).toMatchObject({ pr: { repo: 'ashlrai/phantom', number: 101, files: 3 } });
    expect(markerRows()).toBe(4);
  });

  it('never re-emits on replay — usage would double-count otherwise', async () => {
    const jobsText = [launch('RQ-A'), finish('RQ-A'), merged('RQ-A', 101)].join('\n');
    await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    const second = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(second.emitted).toEqual({ started: 0, usage: 0, ended: 0, merged: 0, reverted: 0 });
    expect(events().filter((e) => e.sessionId === 'RQ-A')).toHaveLength(4);
    expect(markerRows()).toBe(4);
  });

  it('emits a corrective session.ended and pr.reverted when the merge is later reverted', async () => {
    const jobsText = [launch('RQ-A'), finish('RQ-A'), merged('RQ-A', 101)].join('\n');
    await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    const reverted = await syncTelemetryEventsFromLedgers({
      jobsText, now: () => NOW_MS, revertedPrKeys: new Set(['ashlrai/phantom#101']),
    });
    expect(reverted.emitted).toEqual({ started: 0, usage: 0, ended: 1, merged: 0, reverted: 1 });
    const evs = events().filter((e) => e.sessionId === 'RQ-A');
    const endings = evs.filter((e) => e.kind === 'session.ended');
    expect(endings).toHaveLength(2);
    expect(endings[1]).toMatchObject({ outcome: 'failure' });
    expect(evs.find((e) => e.kind === 'pr.reverted')).toMatchObject({ pr: { repo: 'ashlrai/phantom', number: 101 } });
  });

  it('marks a closed-unmerged job as a failure ending with no pr events', async () => {
    const jobsText = [claim('RQ-B'), finish('RQ-B'), closed('RQ-B', 102)].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.emitted).toEqual({ started: 1, usage: 1, ended: 1, merged: 0, reverted: 0 });
    const evs = events().filter((e) => e.sessionId === 'RQ-B');
    expect(evs.find((e) => e.kind === 'session.ended')).toMatchObject({ outcome: 'failure', agent: 'devin' });
    expect(evs.some((e) => e.kind === 'pr.merged' || e.kind === 'pr.reverted')).toBe(false);
  });

  it('emits nothing for an in-flight job still awaiting its merge verdict', async () => {
    const jobsText = [launch('RQ-C'), finish('RQ-C')].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.resolved).toBe(0);
    expect(result.emitted.started).toBe(0);
    expect(events()).toHaveLength(0);
  });

  it('emits nothing for a job with no dispatch evidence', async () => {
    const jobsText = [finish('RQ-D'), merged('RQ-D', 103)].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.emitted.started).toBe(0);
    expect(events()).toHaveLength(0);
  });

  it('emits a failure ending for a nonzero-exit finish', async () => {
    const jobsText = [launch('RQ-E'), finish('RQ-E', { exit_code: 1, failure_class: 'crash' }, T1)].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.emitted).toEqual({ started: 1, usage: 1, ended: 1, merged: 0, reverted: 0 });
    expect(events().find((e) => e.sessionId === 'RQ-E' && e.kind === 'session.ended'))
      .toMatchObject({ outcome: 'failure' });
  });

  it('maps empty finishes by their recorded class: no_diff succeeds, error fails', async () => {
    const jobsText = [
      launch('RQ-F1'), finish('RQ-F1', { empty: true, empty_class: 'no_diff', diff_files: null }),
      launch('RQ-F2'), finish('RQ-F2', { empty: true, empty_class: 'error', diff_files: null }),
    ].join('\n');
    await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(events().find((e) => e.sessionId === 'RQ-F1' && e.kind === 'session.ended'))
      .toMatchObject({ outcome: 'success' });
    expect(events().find((e) => e.sessionId === 'RQ-F2' && e.kind === 'session.ended'))
      .toMatchObject({ outcome: 'failure' });
  });

  it('maps a deferred member task_outcome to abandoned', async () => {
    const jobsText = [
      claim('RQ-G'), finish('RQ-G'),
      line({ event: 'task_outcome', job: 'RQ-G', outcome: 'deferred', ts: T1 }),
    ].join('\n');
    await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(events().find((e) => e.sessionId === 'RQ-G' && e.kind === 'session.ended'))
      .toMatchObject({ outcome: 'abandoned' });
  });

  it('emits session events but no pr events when the job claims two PRs', async () => {
    const jobsText = [
      launch('RQ-H'), finish('RQ-H'),
      merged('RQ-H', 104),
      line({ event: 'publish', job: 'RQ-H', url: 'https://github.com/ashlrai/phantom/pull/105', ts: T1 }),
    ].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.emitted.started).toBe(1);
    expect(result.emitted.merged).toBe(0);
    const evs = events().filter((e) => e.sessionId === 'RQ-H');
    expect(evs.some((e) => e.kind === 'pr.merged')).toBe(false);
  });

  it('treats a verified DONE-NOOP verdict as a successful no-op session', async () => {
    const jobsText = [claim('RQ-I'), noop('RQ-I')].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.emitted).toEqual({ started: 1, usage: 0, ended: 1, merged: 0, reverted: 0 });
    expect(events().find((e) => e.sessionId === 'RQ-I' && e.kind === 'session.ended'))
      .toMatchObject({ outcome: 'success' });
  });

  it('skips the usage event when the finish row recorded no token split', async () => {
    const jobsText = [
      launch('RQ-J'),
      finish('RQ-J', { tokens_in: null, tokens_out: null, tokens_cache_read: null, cost_usd: null }),
      merged('RQ-J', 106),
    ].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.emitted).toEqual({ started: 1, usage: 0, ended: 1, merged: 1, reverted: 0 });
    expect(events().some((e) => e.sessionId === 'RQ-J' && e.kind === 'usage')).toBe(false);
  });

  it('prefers the reward row merge timestamp for pr.merged when present', async () => {
    const jobsText = [launch('RQ-K'), finish('RQ-K'), merged('RQ-K', 107)].join('\n');
    writeRewardSignals([{
      jobId: 'RQ-K', pool: 'devin', repo: 'ashlrai/phantom', merged: true,
      dispatchedAt: T0, mergedAt: '2026-10-28T15:30:00.000Z',
    }], { path: rewardSignalPath(), now: NOW });
    await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    const pr = events().find((e) => e.sessionId === 'RQ-K' && e.kind === 'pr.merged');
    expect(pr?.ts).toBe('2026-10-28T15:30:00.000Z');
  });

  it('reports the jobs ledger state it observed: injected, missing or read', async () => {
    const jobsText = [launch('RQ-L'), finish('RQ-L'), merged('RQ-L', 108)].join('\n');
    const injected = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(injected.jobsState).toBe('injected');

    // A runs dir with no jobs.jsonl is the designed ledger-free absence.
    const emptyRuns = join(directory, 'empty-runs');
    mkdirSync(emptyRuns, { recursive: true });
    const absent = await syncTelemetryEventsFromLedgers({ runsDir: emptyRuns, now: () => NOW_MS });
    expect(absent.state).toBe('ok');
    expect(absent.jobsState).toBe('missing');
    expect(absent.detail).toBe('jobs ledger absent');

    // A real ledger tail read reports 'read'.
    const runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), `${jobsText}\n`, { mode: 0o600 });
    const read = await syncTelemetryEventsFromLedgers({ runsDir, now: () => NOW_MS });
    expect(read.jobsState).toBe('read');
    expect(read.jobsTruncated).toBe(false);
  });

  it('counts recordEvent refusals at the write boundary instead of dropping them silently', async () => {
    // A credential-shaped lane flows into every planned event's agent
    // field: assertNoSecrets refuses each write, the events stay
    // unmarked for retry, and the pass still reports 'ok' — the
    // refusal tally is the only evidence the channel is dropping
    // rows. Before `refused` existed this looked identical to a quiet
    // window.
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    // finish() stamps lane:'devin' by default and the fold's lane is
    // newest-recognized-wins, so the credential shape must ride the
    // finish row (and the launch row for the dispatch scan) to reach
    // the emitted events' agent field.
    const jobsText = [launch('RQ-R', token), finish('RQ-R', { lane: token }), merged('RQ-R', 109)].join('\n');
    const result = await syncTelemetryEventsFromLedgers({ jobsText, now: () => NOW_MS });
    expect(result.state).toBe('ok');
    expect(result.resolved).toBe(1);
    expect(result.refused).toBe(4); // session.started, usage, session.ended, pr.merged
    expect(result.emitted).toEqual({ started: 0, usage: 0, ended: 0, merged: 0, reverted: 0 });
    expect(result.deferred).toBe(0);
    expect(events().some((e) => e.sessionId === 'RQ-R')).toBe(false);
    // Nothing was marked — every refused event retries next pass, so
    // the marker journal is never even created.
    expect(existsSync(telemetryFeedMarkerPath())).toBe(false);
  });
});

describe('telemetryFeedOutcome', () => {
  const base = {
    job_id: 'RQ-X', lane: null, model: null, tier: null, work_class: null, repo: null,
    merged: null, reverted: null, ci_first_pass: null, cost_usd: null,
    pool_pct_used: null, wall_s: null, tokens_total: null, acus: null, tokens_in: null,
    tokens_out: null, tokens_cache_read: null, tokens_cache_write: null, usage_source: null,
    usage_missing: null, ttm_s: null, queue_wait_s: null, ci_wall_s: null, empty: null,
    diff_files: null, diff_lines: null, exit_code: null, failure_class: null,
    empty_class: null, empty_tag: null, task_outcome: null, lane_hint_blocked_by: null,
    noop: null, noop_reason: null, skipped: null, deferred: null, defer_repeat_of: null,
    passk: null, cross_review: null, merge_queue: null,
  } as unknown as RouterOutcome;

  it('is null for unresolved and launch-decision-only verdicts', () => {
    expect(telemetryFeedOutcome(base)).toBeNull();
    expect(telemetryFeedOutcome({ ...base, skipped: true })).toBeNull();
    expect(telemetryFeedOutcome({ ...base, deferred: true })).toBeNull();
  });

  it('maps each standing verdict family', () => {
    expect(telemetryFeedOutcome({ ...base, merged: true })).toBe('success');
    expect(telemetryFeedOutcome({ ...base, merged: true, reverted: true })).toBe('failure');
    expect(telemetryFeedOutcome({ ...base, merged: false })).toBe('failure');
    expect(telemetryFeedOutcome({ ...base, noop: true })).toBe('success');
    expect(telemetryFeedOutcome({ ...base, task_outcome: 'deferred' })).toBe('abandoned');
    expect(telemetryFeedOutcome({ ...base, task_outcome: 'failed' })).toBe('failure');
    expect(telemetryFeedOutcome({ ...base, empty: true, empty_class: 'no_diff' })).toBe('success');
    expect(telemetryFeedOutcome({ ...base, empty: true, empty_class: 'error' })).toBe('failure');
    expect(telemetryFeedOutcome({ ...base, empty: true, empty_tag: 'pool_cap' })).toBe('failure');
    expect(telemetryFeedOutcome({ ...base, failure_class: 'crash' })).toBe('failure');
    expect(telemetryFeedOutcome({ ...base, exit_code: 0 })).toBeNull();
    expect(telemetryFeedOutcome({ ...base, exit_code: 2 })).toBe('failure');
  });
});

describe('planJobEmissions', () => {
  it('plans started before usage before ended, and marks dedup against seen', () => {
    const o = {
      job_id: 'RQ-P', lane: 'devin', model: 'swe-2', work_class: 'code', repo: 'ashlrai/phantom',
      merged: true, reverted: null, empty: null, failure_class: null, exit_code: null,
      task_outcome: null, noop: null, empty_class: null, empty_tag: null,
      tokens_in: 10, tokens_out: 5, tokens_cache_read: null, cost_usd: null, wall_s: 60,
      diff_files: 1, ci_first_pass: null,
    } as unknown as RouterOutcome;
    const scan = { dispatches: [Date.parse(T0)], endMs: Date.parse(T2), revertMs: null, prKeys: new Set<string>() };
    const planned = planJobEmissions(o, scan, undefined, new Set(), NOW_MS);
    expect(planned.map((p) => p.mark)).toEqual(['s', 'u', 'e:success']);
    expect(planned[0]!.input).toMatchObject({ kind: 'session.started', sessionId: 'RQ-P', agent: 'devin', model: 'swe-2', taskType: 'code', repo: 'ashlrai/phantom' });
    const seen = new Set(planned.map((p) => JSON.stringify(['RQ-P', p.mark])));
    expect(planJobEmissions(o, scan, undefined, seen, NOW_MS)).toEqual([]);
  });
});

