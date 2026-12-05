/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  attachSpendCosts, foldJobsLedgerSessionLifecycle, syncSessionLifecycleTelemetry,
} from '../src/core/metrics/session-lifecycle.js';
import { foldSpendCalls } from '../src/core/router/outcomes.js';
import { metricsFile, readTelemetry } from '../src/core/metrics/telemetry.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const LAUNCH_TS = '2026-10-28T10:00:00-0400';
const FAILED_TS = '2026-10-28T11:00:00-0400';
const FINISH_TS = '2026-10-28T12:00:00-0400';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const launch = (job: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane: 'devin', model: 'swe-2', tier: 'work', ts: LAUNCH_TS, ...extra });
const launchFailed = (job: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'launch_failed', job, lane: 'devin', reason: 'provider_unavailable', class: 'retryable', attempt: 1, max_attempts: 3, action: 'retry', ts: FAILED_TS, ...extra });
const finish = (job: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'finish', job, lane: 'devin', wall_s: 600, ts: FINISH_TS, ...extra });

let directory: string;
let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'session-lifecycle-')));
  chmodSync(directory, 0o700);
  home = join(directory, 'home');
  mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
  chmodSync(home, 0o700);
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(directory, { recursive: true, force: true });
});

const journalRows = () => readTelemetry();

describe('foldJobsLedgerSessionLifecycle', () => {
  it('emits session.started, session.ended and usage for a clean launch/finish pair', () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, tokens_in: 1200, tokens_out: 300, tokens_cache_read: 800, tokens_total: 1500 }),
    ].join('\n');
    const { candidates, launches, finishes } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    expect(launches).toBe(1);
    expect(finishes).toBe(1);
    expect(candidates).toEqual([
      {
        kind: 'session.started', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
        repo: 'ashlrai/phantom', strategy: 'work', ts: '2026-10-28T14:00:00.000Z',
      },
      {
        kind: 'session.ended', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
        repo: 'ashlrai/phantom', strategy: 'work', ts: '2026-10-28T16:00:00.000Z', outcome: 'success', wallMs: 600_000,
      },
      {
        kind: 'usage', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
        repo: 'ashlrai/phantom', strategy: 'work', ts: '2026-10-28T16:00:00.000Z', inputTokens: 1200, outputTokens: 300, cachedTokens: 800,
      },
    ]);
  });

  it('maps finish evidence to the honest outcome vocabulary', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ exit_code: 0 }, 'success'],
      [{ exit_code: 0, empty: true, empty_class: 'no_diff' }, 'success'],
      [{ exit_code: 1 }, 'failure'],
      [{ exit_code: 124 }, 'abandoned'],
      [{ empty: true, empty_class: 'unknown' }, 'abandoned'],
      [{ empty: true, empty_class: 'error', exit_code: 1 }, 'failure'],
      [{ exit_code: 0, failure_reason: 'agent_exit_nonzero' }, 'failure'],
      [{ exit_code: 0, failure_class: 'authentication' }, 'failure'],
    ];
    for (const [extra, outcome] of cases) {
      const text = [launch('RQ-A'), finish('RQ-A', extra)].join('\n');
      const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
      const ended = candidates.find((c) => c.kind === 'session.ended');
      expect(ended, JSON.stringify(extra)).toMatchObject({ outcome });
    }
  });

  it('re-derives empty_class for rows written before the field existed', () => {
    const text = [
      launch('RQ-A'), finish('RQ-A', { empty: true, exit_code: null, ts: FINISH_TS }),
      launch('RQ-B'), finish('RQ-B', { empty: true, exit_code: 0, pool_error: 'rate_limit', ts: FINISH_TS }),
      launch('RQ-C'), finish('RQ-C', { empty: true, exit_code: 0, ts: FINISH_TS }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    const outcomes = candidates.filter((c) => c.kind === 'session.ended').map((c) => c.outcome);
    expect(outcomes).toEqual(['abandoned', 'failure', 'success']);
  });

  it('falls back to the launch/finish stamp delta when wall_s is absent', () => {
    const text = [
      launch('RQ-A', { ts: '2026-10-28T10:00:00.000Z' }),
      finish('RQ-A', { wall_s: null, ts: '2026-10-28T10:30:00.000Z' }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    const ended = candidates.find((c) => c.kind === 'session.ended');
    expect(ended).toMatchObject({ wallMs: 30 * 60_000 });
  });

  it('closes a launch_failed attempt as session.ended abandoned on the stamp delta', () => {
    const text = [
      launch('RQ-A'),
      launchFailed('RQ-A'),
      launch('RQ-B'),
      launchFailed('RQ-B', { action: 'give_up', attempt: 3, retry_at: null }),
      launch('RQ-C'),
      launchFailed('RQ-C', { ts: '2026-10-28T09:00:00-0400' }),
    ].join('\n');
    const { candidates, launchFailures } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    expect(launchFailures).toBe(3);
    const ended = candidates.filter((c) => c.kind === 'session.ended');
    // RQ-A and RQ-B died one hour after launch; RQ-C's failure predates
    // its launch — no honest wall, so no ended row for it.
    expect(ended).toEqual([
      expect.objectContaining({ sessionId: 'RQ-A', outcome: 'abandoned', wallMs: 60 * 60_000, ts: '2026-10-28T15:00:00.000Z' }),
      expect.objectContaining({ sessionId: 'RQ-B', outcome: 'abandoned', wallMs: 60 * 60_000, ts: '2026-10-28T15:00:00.000Z' }),
    ]);
  });

  it('keeps per-attempt walls across a failed launch retried to success', () => {
    const text = [
      launch('RQ-A', { ts: '2026-10-28T10:00:00.000Z' }),
      launchFailed('RQ-A', { ts: '2026-10-28T10:05:00.000Z' }),
      launch('RQ-A', { ts: '2026-10-28T10:10:00.000Z' }),
      finish('RQ-A', { wall_s: null, ts: '2026-10-28T10:40:00.000Z', exit_code: 0 }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    const ended = candidates.filter((c) => c.kind === 'session.ended');
    expect(ended).toEqual([
      expect.objectContaining({ outcome: 'abandoned', wallMs: 5 * 60_000 }),
      expect.objectContaining({ outcome: 'success', wallMs: 30 * 60_000 }),
    ]);
  });

  it('emits no ended row for launch_failed without an in-window launch', () => {
    const text = [
      launchFailed('RQ-A'),
      line({ event: 'launch_terminal', job: 'RQ-B', reason: 'launcher-exited', ts: FAILED_TS }),
      launch('RQ-B'),
    ].join('\n');
    const { candidates, launchFailures } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    expect(launchFailures).toBe(1);
    // launch_terminal is queue machinery (deferrals, skips, spawn
    // failures), not a session death — it never closes a session here.
    expect(candidates.filter((c) => c.kind === 'session.ended')).toEqual([]);
    expect(candidates.map((c) => c.kind)).toEqual(['session.started']);
  });

  it('skips session.ended when no honest wall time exists but still emits usage', () => {
    const text = [
      finish('RQ-A', { wall_s: null, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    expect(candidates.map((c) => c.kind)).toEqual(['usage']);
  });

  it('emits usage with the recorded measure: the split when present, else totalTokens', () => {
    const text = [
      launch('RQ-A'), finish('RQ-A', { tokens_total: 900, exit_code: 0 }),
      launch('RQ-B'), finish('RQ-B', { tokens_in: 100, tokens_out: 50, tokens_cache_read: 0, exit_code: 0 }),
      launch('RQ-C'), finish('RQ-C', { tokens_in: 10, tokens_out: 5, tokens_total: 999, exit_code: 0 }),
      launch('RQ-D'), finish('RQ-D', { tokens_in: 10, exit_code: 0 }),
      launch('RQ-E'), finish('RQ-E', { tokens_total: -5, exit_code: 0 }),
      launch('RQ-F'), finish('RQ-F', { tokens_cache_read: 40, exit_code: 0 }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    const usage = candidates.filter((c) => c.kind === 'usage');
    // RQ-D's partial split, RQ-E's negative total and RQ-F's cache-only row
    // record no complete measure — no usage row rather than a fabricated one.
    expect(usage).toHaveLength(3);
    expect(usage[0]).toMatchObject({ sessionId: 'RQ-A', totalTokens: 900 });
    expect(usage[0]).not.toHaveProperty('inputTokens');
    expect(usage[0]).not.toHaveProperty('outputTokens');
    expect(usage[1]).toMatchObject({ sessionId: 'RQ-B', inputTokens: 100, outputTokens: 50, cachedTokens: 0 });
    // The split wins when the ledger records both; totalTokens is not duplicated onto the row.
    expect(usage[2]).toMatchObject({ sessionId: 'RQ-C', inputTokens: 10, outputTokens: 5 });
    expect(usage[2]).not.toHaveProperty('totalTokens');
  });

  it('excludes batch wrappers, node-pool rows, undated and future rows', () => {
    const text = [
      launch('RQ-BATCH-7'), finish('RQ-BATCH-7'),
      line({ schema: 'phm-node-runner.v1', event: 'launch', job: 'node-1', lane: 'devin', ts: LAUNCH_TS }),
      line({ event: 'launch', job: 'RQ-C', lane: 'devin', ts: '2026-10-29T00:00:00.000Z' }),
      line({ event: 'launch', job: 'RQ-D', lane: 'devin' }),
      line({ event: 'finish', job: 'RQ-E', lane: 'devin', wall_s: 5 }),
      launch('RQ-F', { batch_size: 4 }),
      line({ event: 'launch', job: 'RQ-G', lane: 'devin', launched: false, ts: LAUNCH_TS }),
      launch('RQ-H'),
    ].join('\n');
    const { candidates, launches } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    expect(launches).toBe(1);
    expect(candidates.map((c) => c.sessionId)).toEqual(['RQ-H']);
    expect(candidates[0]!.kind).toBe('session.started');
  });

  it('attributes agent/model/repo per row and reports unknown on conflict', () => {
    const text = [
      line({ event: 'launch', job: 'RQ-A', lane: 'devin', model: 'swe-2', repo: 'ashlrai/phantom', ts: LAUNCH_TS }),
      line({ event: 'launch', job: 'RQ-B', lane: 'codex', repo: 'ashlrai/phantom', ts: LAUNCH_TS }),
      line({ event: 'finish', job: 'RQ-B', lane: 'claude', wall_s: 10, ts: FINISH_TS }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    const startedA = candidates.find((c) => c.sessionId === 'RQ-A');
    const endedB = candidates.find((c) => c.sessionId === 'RQ-B' && c.kind === 'session.ended');
    expect(startedA).toMatchObject({ agent: 'devin', model: 'swe-2', repo: 'ashlrai/phantom' });
    // The finish row's own lane wins; the job's single observed repo fills in.
    expect(endedB).toMatchObject({ agent: 'claude', repo: 'ashlrai/phantom' });
    expect(endedB).not.toHaveProperty('model');
  });

  it('stamps strategy from the recorded queue tier and stays absent without honest evidence', () => {
    const text = [
      // RQ-A: launch records frontier; the finish carries no tier, so the
      // job's single observed tier fills every candidate.
      launch('RQ-A', { tier: 'frontier' }),
      finish('RQ-A', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
      // RQ-B: no tier anywhere — strategy stays absent, never guessed.
      line({ event: 'launch', job: 'RQ-B', lane: 'devin', ts: LAUNCH_TS }),
      finish('RQ-B', { exit_code: 0, wall_s: 60, ts: FINISH_TS }),
      // RQ-C: the launch's work tier and an enqueue's fast tier disagree —
      // the finish row records no tier of its own, so the conflicting
      // fallback withholds strategy on the ended/usage rows while the
      // launch row's own 'work' still stamps session.started.
      launch('RQ-C', { tier: 'work' }),
      line({ event: 'enqueue', job: 'RQ-C', repo: 'ashlrai/phantom', lane: 'devin', tier: 'fast', ts: LAUNCH_TS }),
      finish('RQ-C', { exit_code: 0, wall_s: 60, ts: FINISH_TS }),
      // RQ-D: an off-vocabulary tier is not a strategy.
      launch('RQ-D', { tier: 'turbo' }),
      finish('RQ-D', { exit_code: 0, wall_s: 60, ts: FINISH_TS }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    for (const c of candidates.filter((x) => x.sessionId === 'RQ-A')) expect(c.strategy).toBe('frontier');
    for (const c of candidates.filter((x) => x.sessionId === 'RQ-B')) expect(c).not.toHaveProperty('strategy');
    const cRows = candidates.filter((x) => x.sessionId === 'RQ-C');
    expect(cRows.find((x) => x.kind === 'session.started')?.strategy).toBe('work');
    for (const c of cRows.filter((x) => x.kind !== 'session.started')) expect(c).not.toHaveProperty('strategy');
    for (const c of candidates.filter((x) => x.sessionId === 'RQ-D')) expect(c).not.toHaveProperty('strategy');
  });
});

describe('foldSpendCalls', () => {
  const spendText = (rows: Array<Record<string, unknown>>) => rows.map(line).join('\n');

  it('keeps dated priced calls per job and skips unattributable or future rows', () => {
    const map = foldSpendCalls(spendText([
      { job: 'RQ-A', cost_usd: 1.5, ts: '2026-10-28T15:00:00.000Z' },
      { job_id: 'RQ-A', usd: 0.5, at: '2026-10-28T15:30:00.000Z', cost_estimated: true },
      { id: 'RQ-B', cost: 2, timestamp: '2026-10-28T15:00:00.000Z' },
      { cost_usd: 9, ts: '2026-10-28T15:00:00.000Z' },
      { job: 'RQ-C', cost_usd: 9, ts: '2026-10-29T00:00:00.000Z' },
    ]), NOW_MS);
    expect(map.get('RQ-A')).toEqual({
      poisoned: false,
      calls: [
        { ms: Date.parse('2026-10-28T15:00:00.000Z'), cost: 1.5 },
        { ms: Date.parse('2026-10-28T15:30:00.000Z'), cost: 0.5 },
      ],
    });
    expect(map.get('RQ-B')).toEqual({ poisoned: false, calls: [{ ms: Date.parse('2026-10-28T15:00:00.000Z'), cost: 2 }] });
    expect(map.has('RQ-C')).toBe(false);
  });

  it('poisons a job on unpriced, undated, ambiguous or partially future receipts', () => {
    const cases: Array<Record<string, unknown>[]> = [
      [{ job: 'RQ-A', ts: '2026-10-28T15:00:00.000Z' }],
      [{ job: 'RQ-A', cost_usd: 1 }],
      [{ job: 'RQ-A', cost_usd: -1, ts: '2026-10-28T15:00:00.000Z' }],
      [{ job: 'RQ-A', cost_usd: 1, ts: '2026-10-28T15:00:00.000Z', at: '2026-10-28T15:01:00.000Z' }],
      [{ job: 'RQ-A', cost_usd: 1, ts: '2026-10-28T15:00:00.000Z', at: '2026-10-29T00:00:00.000Z' }],
    ];
    for (const rows of cases) {
      const map = foldSpendCalls(spendText(rows), NOW_MS);
      expect(map.get('RQ-A')?.poisoned, JSON.stringify(rows)).toBe(true);
      expect(map.get('RQ-A')?.calls).toEqual([]);
    }
  });

  it('keeps earlier calls when a later row poisons, but reports no calls', () => {
    const map = foldSpendCalls(spendText([
      { job: 'RQ-A', cost_usd: 1, ts: '2026-10-28T15:00:00.000Z' },
      { job: 'RQ-A', cost_usd: 2 },
    ]), NOW_MS);
    expect(map.get('RQ-A')).toEqual({ poisoned: true, calls: [] });
  });

  it('returns an empty map when any nonblank line is undecodable', () => {
    const map = foldSpendCalls([
      line({ job: 'RQ-A', cost_usd: 1, ts: '2026-10-28T15:00:00.000Z' }),
      '{"job":"RQ-A"',
    ].join('\n'), NOW_MS);
    expect(map.size).toBe(0);
  });
});

describe('attachSpendCosts', () => {
  const jobsWithTwoFinishes = () => [
    launch('RQ-A'),
    finish('RQ-A', { exit_code: 1, wall_s: 600, ts: '2026-10-28T11:00:00-0400', tokens_in: 100, tokens_out: 50 }),
    finish('RQ-A', { exit_code: 0, wall_s: 600, ts: FINISH_TS, tokens_in: 200, tokens_out: 80 }),
  ].join('\n');

  it('splits dated calls across per-attempt windows', () => {
    const { candidates } = foldJobsLedgerSessionLifecycle(jobsWithTwoFinishes(), NOW_MS);
    const spend = foldSpendCalls([
      line({ job: 'RQ-A', cost_usd: 1, ts: '2026-10-28T14:30:00.000Z' }),
      line({ job: 'RQ-A', cost_usd: 2, ts: '2026-10-28T15:30:00.000Z' }),
      line({ job: 'RQ-A', cost_usd: 4, ts: '2026-10-28T16:30:00.000Z' }),
      line({ job: 'RQ-B', cost_usd: 9, ts: '2026-10-28T15:00:00.000Z' }),
    ].join('\n'), NOW_MS);
    const out = attachSpendCosts(candidates, spend);
    const usage = out.filter((c) => c.kind === 'usage');
    expect(usage).toHaveLength(2);
    // First window (-inf, 15:00Z] takes the 14:30 call; the 15:30 call lands
    // in (15:00Z, 16:00Z]; the 16:30 straggler sits outside every window.
    expect(usage[0]).toMatchObject({ ts: '2026-10-28T15:00:00.000Z', costUsd: 1 });
    expect(usage[1]).toMatchObject({ ts: '2026-10-28T16:00:00.000Z', costUsd: 2 });
    expect(out.filter((c) => c.kind !== 'usage').every((c) => !('costUsd' in c))).toBe(true);
  });

  it('emits costUsd 0 for a measured-empty window and skips poisoned, future-only or absent jobs', () => {
    const jobs = [
      launch('RQ-A'), finish('RQ-A', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
      launch('RQ-B'), finish('RQ-B', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
      launch('RQ-C'), finish('RQ-C', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
      launch('RQ-E'), finish('RQ-E', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(jobs, NOW_MS);
    const spend = foldSpendCalls([
      line({ job: 'RQ-A', cost_usd: 3, ts: '2026-10-29T00:00:00.000Z' }), // future: skipped, entry never forms
      line({ job: 'RQ-B', cost_usd: 1 }),                                 // undated: poisons RQ-B
      line({ job: 'RQ-D', cost_usd: 7, ts: '2026-10-28T15:00:00.000Z' }), // no usage rows: unattributed
      line({ job: 'RQ-E', cost_usd: 5, ts: '2026-10-28T17:00:00.000Z' }), // after the finish: outside the window
    ].join('\n'), NOW_MS);
    const out = attachSpendCosts(candidates, spend);
    const usage = out.filter((c) => c.kind === 'usage');
    expect(usage).toHaveLength(4);
    expect(usage.find((c) => c.sessionId === 'RQ-A')).not.toHaveProperty('costUsd');
    expect(usage.find((c) => c.sessionId === 'RQ-B')).not.toHaveProperty('costUsd');
    expect(usage.find((c) => c.sessionId === 'RQ-C')).not.toHaveProperty('costUsd');
    // The job's only call lands after its finish, so the measured window sum is 0.
    expect(usage.find((c) => c.sessionId === 'RQ-E')).toMatchObject({ costUsd: 0 });
  });
});

describe('syncSessionLifecycleTelemetry', () => {
  it('appends session rows to the telemetry journal and dedups on replay', async () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, tokens_in: 10, tokens_out: 5, wall_s: 60 }),
    ].join('\n');
    const first = await syncSessionLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(first.state).toBe('read');
    expect(first.recorded).toBe(3);
    const kinds = journalRows().map((e) => e.kind);
    expect(kinds).toEqual(['session.started', 'session.ended', 'usage']);

    const second = await syncSessionLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(3);
    expect(journalRows()).toHaveLength(3);
  });

  it('journals launch_failed attempts as abandoned session.ended rows and dedups replay', async () => {
    const text = [
      launch('RQ-A'),
      launchFailed('RQ-A', { action: 'give_up', attempt: 3, retry_at: null }),
    ].join('\n');
    const first = await syncSessionLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(first.state).toBe('read');
    expect(first.launches).toBe(1);
    expect(first.launchFailures).toBe(1);
    expect(first.recorded).toBe(2);
    const rows = journalRows();
    expect(rows.map((e) => e.kind)).toEqual(['session.started', 'session.ended']);
    expect(rows[1]).toMatchObject({
      kind: 'session.ended', sessionId: 'RQ-A', outcome: 'abandoned', wallMs: 60 * 60_000,
    });

    const second = await syncSessionLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(2);
    expect(journalRows()).toHaveLength(2);
  });

  it('reports missing ledger state without writing', async () => {
    const result = await syncSessionLifecycleTelemetry({ runsDir: join(directory, 'empty-runs'), now: NOW });
    expect(result.state).toBe('missing');
    expect(result.recorded).toBe(0);
    expect(existsSync(metricsFile())).toBe(false);
  });

  it('fails closed when the telemetry journal cannot be read for dedup', async () => {
    const file = metricsFile();
    mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
    writeFileSync(file, 'x'.repeat(64 * 1024 * 1024 + 1));
    const text = [launch('RQ-A')].join('\n');
    const result = await syncSessionLifecycleTelemetry({ jobsText: text, now: NOW });
    expect(result.state).toBe('telemetry-unreadable');
    expect(result.recorded).toBe(0);
  });

  it('joins api-spend costs onto usage rows as costUsd', async () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, wall_s: 600, ts: FINISH_TS, tokens_in: 1200, tokens_out: 300 }),
    ].join('\n');
    const spend = [
      line({ job: 'RQ-A', cost_usd: 1.25, ts: '2026-10-28T15:00:00.000Z' }),
      line({ job: 'RQ-A', cost_usd: 0.75, ts: '2026-10-28T15:30:00.000Z', cost_estimated: true }),
    ].join('\n');
    const result = await syncSessionLifecycleTelemetry({ jobsText: text, spendText: spend, now: NOW });
    expect(result.state).toBe('read');
    expect(result.spendState).toBe('read');
    expect(result.recorded).toBe(3);
    const usage = journalRows().find((e) => e.kind === 'usage');
    expect(usage).toMatchObject({ sessionId: 'RQ-A', costUsd: 2, inputTokens: 1200, outputTokens: 300 });
  });

  it('records totalTokens for a total-only finish and still joins its spend', async () => {
    const text = [
      launch('RQ-A', { lane: 'codex' }),
      finish('RQ-A', { lane: 'codex', exit_code: 0, wall_s: 600, ts: FINISH_TS, tokens_total: 4200 }),
    ].join('\n');
    const spend = line({ job: 'RQ-A', cost_usd: 0.5, ts: '2026-10-28T15:00:00.000Z' });
    const result = await syncSessionLifecycleTelemetry({ jobsText: text, spendText: spend, now: NOW });
    expect(result.recorded).toBe(3);
    const usage = journalRows().find((e) => e.kind === 'usage');
    expect(usage).toMatchObject({ sessionId: 'RQ-A', agent: 'codex', totalTokens: 4200, costUsd: 0.5 });
    expect(usage).not.toHaveProperty('inputTokens');
    expect(usage).not.toHaveProperty('outputTokens');
  });

  it('reports spendState and withholds costUsd when the spend tail is absent or unreadable', async () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, wall_s: 600, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    const missing = await syncSessionLifecycleTelemetry({
      jobsText: text, runsDir: join(directory, 'empty-runs'), now: NOW,
    });
    expect(missing.spendState).toBe('missing');
    const usage = journalRows().find((e) => e.kind === 'usage');
    expect(usage).not.toHaveProperty('costUsd');
  });

  it('stamps taskType from each job\'s newest work-market route_decision', async () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
      launch('RQ-B'),
      finish('RQ-B', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
      launch('RQ-C'),
      finish('RQ-C', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    const market = [
      line({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-A', work_class: 'bulk', ts: 1 }),
      line({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-A', work_class: 'judgment', ts: 2 }),
      line({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-B', work_class: 'Unknown', ts: 2 }),
      line({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-B', work_class: 'repair', ts: 4102444800 }),
      line({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-D', work_class: 'feature', ts: 2 }),
    ].join('\n');
    const result = await syncSessionLifecycleTelemetry({ jobsText: text, marketText: market, now: NOW });
    expect(result.state).toBe('read');
    expect(result.marketState).toBe('read');
    expect(result.marketTruncated).toBe(false);
    expect(result.recorded).toBe(9);
    const rows = journalRows();
    // RQ-A's newest decision (ts 2) wins over the older bulk receipt.
    for (const e of rows.filter((r) => r.sessionId === 'RQ-A')) expect(e.taskType).toBe('judgment');
    // RQ-B's only in-window receipt recorded 'Unknown' (rejected) and its
    // newer receipt is future-dated — the job stays unclassified.
    for (const e of rows.filter((r) => r.sessionId === 'RQ-B')) expect(e).not.toHaveProperty('taskType');
    // RQ-C has no route_decision at all; RQ-D's class has no session rows.
    for (const e of rows.filter((r) => r.sessionId === 'RQ-C')) expect(e).not.toHaveProperty('taskType');
  });

  it('reads work-market.jsonl from the runs dir when marketText is not injected', async () => {
    const runs = join(directory, 'runs');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), `${text}\n`);
    writeFileSync(join(runs, 'metrics', 'work-market.jsonl'), `${line({
      schema: 'work-market.v1', event: 'route_decision', job: 'RQ-A', work_class: 'standard', ts: 2,
    })}\n`);
    const result = await syncSessionLifecycleTelemetry({ runsDir: runs, now: NOW });
    expect(result.marketState).toBe('read');
    for (const e of journalRows()) expect(e.taskType).toBe('standard');
  });

  it('reports marketState and leaves taskType absent when the market tail is missing', async () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, wall_s: 600, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    const result = await syncSessionLifecycleTelemetry({
      jobsText: text, runsDir: join(directory, 'empty-runs'), now: NOW,
    });
    expect(result.marketState).toBe('missing');
    expect(result.marketTruncated).toBe(false);
    expect(result.recorded).toBe(3);
    for (const e of journalRows()) expect(e).not.toHaveProperty('taskType');
  });

  it('does not backfill taskType onto already-recorded rows', async () => {
    const text = [
      launch('RQ-A'),
      finish('RQ-A', { exit_code: 0, wall_s: 60, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    await syncSessionLifecycleTelemetry({ jobsText: text, now: NOW });
    const market = line({
      schema: 'work-market.v1', event: 'route_decision', job: 'RQ-A', work_class: 'judgment', ts: 2,
    });
    const second = await syncSessionLifecycleTelemetry({ jobsText: text, marketText: market, now: NOW });
    expect(second.marketState).toBe('read');
    expect(second.skippedRecorded).toBe(3);
    expect(second.recorded).toBe(0);
    for (const e of journalRows()) expect(e).not.toHaveProperty('taskType');
  });
});
