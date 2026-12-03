/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldJobsLedgerSessionLifecycle, syncSessionLifecycleTelemetry,
} from '../src/core/metrics/session-lifecycle.js';
import { metricsFile, readTelemetry } from '../src/core/metrics/telemetry.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const LAUNCH_TS = '2026-10-28T10:00:00-0400';
const FINISH_TS = '2026-10-28T12:00:00-0400';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const launch = (job: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane: 'devin', model: 'swe-2', tier: 'work', ts: LAUNCH_TS, ...extra });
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
        repo: 'ashlrai/phantom', ts: '2026-10-28T14:00:00.000Z',
      },
      {
        kind: 'session.ended', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
        repo: 'ashlrai/phantom', ts: '2026-10-28T16:00:00.000Z', outcome: 'success', wallMs: 600_000,
      },
      {
        kind: 'usage', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
        repo: 'ashlrai/phantom', ts: '2026-10-28T16:00:00.000Z', inputTokens: 1200, outputTokens: 300, cachedTokens: 800,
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

  it('skips session.ended when no honest wall time exists but still emits usage', () => {
    const text = [
      finish('RQ-A', { wall_s: null, ts: FINISH_TS, tokens_in: 10, tokens_out: 5 }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    expect(candidates.map((c) => c.kind)).toEqual(['usage']);
  });

  it('emits usage only when the input/output split is recorded', () => {
    const text = [
      launch('RQ-A'), finish('RQ-A', { tokens_total: 900, exit_code: 0 }),
      launch('RQ-B'), finish('RQ-B', { tokens_in: 100, tokens_out: 50, tokens_cache_read: 0, exit_code: 0 }),
    ].join('\n');
    const { candidates } = foldJobsLedgerSessionLifecycle(text, NOW_MS);
    const usage = candidates.filter((c) => c.kind === 'usage');
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ sessionId: 'RQ-B', inputTokens: 100, outputTokens: 50, cachedTokens: 0 });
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
});
