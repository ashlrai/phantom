/** Inert fixtures only. No provider calls, native profiles or credentials. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ashlrHome } from '../src/core/cloud/store.js';
import {
  foldJobsTelemetryInputs, syncJobsTelemetry, TELEMETRY_SYNC_MAX_PER_PASS,
} from '../src/core/metrics/jobs-telemetry-sync.js';
import { metricsFile, readTelemetry } from '../src/core/metrics/telemetry.js';

const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const TS = '2026-11-29T10:00:00.000Z';
const epochSeconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);
const line = (row: Record<string, unknown>): string => JSON.stringify(row);

const launch = (job: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'launch', job, lane: 'claude', model: 'claude-sonnet-5-5', repo: 'phantom', tier: 'mid', ts: TS, ...extra });
const finish = (job: string, extra: Record<string, unknown> = {}) =>
  line({
    event: 'finish', job, lane: 'claude', exit_code: 0, wall_s: 120, empty: false,
    tokens_in: 1000, tokens_out: 500, tokens_cached: 200, cost: 1.5, ts: TS, ...extra,
  });
const publish = (job: string, url: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'publish', job, lane: 'claude', url, class: 'pr', ts: TS, ...extra });
const outcome = (job: string, state: string, url: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'outcome', job, state, url, ts: TS, ...extra });
const PR = 'https://github.com/ashlrai/phantom/pull/11111';

describe('foldJobsTelemetryInputs', () => {
  it('folds a full lifecycle into session.ended, usage, pr.opened and pr.merged', () => {
    const inputs = foldJobsTelemetryInputs([
      launch('RQ-A'), finish('RQ-A'), publish('RQ-A', PR), outcome('RQ-A', 'MERGED', PR),
    ].join('\n') + '\n', NOW_MS);
    const kinds = inputs.map(i => i.kind).sort();
    expect(kinds).toEqual(['pr.merged', 'pr.opened', 'session.ended', 'usage']);
    const ended = inputs.find(i => i.kind === 'session.ended');
    expect(ended).toMatchObject({
      sessionId: 'RQ-A', agent: 'claude', model: 'claude-sonnet-5-5',
      outcome: 'success', wallMs: 120_000,
    });
    const usage = inputs.find(i => i.kind === 'usage');
    expect(usage).toMatchObject({ inputTokens: 1000, outputTokens: 500, cachedTokens: 200, costUsd: 1.5, wallMs: 120_000 });
    const opened = inputs.find(i => i.kind === 'pr.opened');
    expect(opened).toMatchObject({ sessionId: 'RQ-A', agent: 'claude', pr: { repo: 'ashlrai/phantom', number: 11111 } });
    const merged = inputs.find(i => i.kind === 'pr.merged');
    expect(merged).toMatchObject({ pr: { repo: 'ashlrai/phantom', number: 11111 } });
    // Merge evidence never claims deployment.
    expect(merged && 'pr' in merged ? merged.pr.deployedToProduction : undefined).toBeUndefined();
    // Session events carry the job's single observed PR repository.
    expect(ended?.repo).toBe('ashlrai/phantom');
    // Events are dated by the ledger stamps, not the fold time.
    expect(ended?.ts).toBe(new Date(Date.parse(TS)).toISOString());
  });

  it('prefers the finish row epoch ended_ts over its receipt ts', () => {
    const endedAt = '2026-11-29T11:30:00.000Z';
    const inputs = foldJobsTelemetryInputs(
      finish('RQ-A', { ended_ts: epochSeconds(endedAt), ts: TS }) + '\n', NOW_MS);
    expect(inputs.find(i => i.kind === 'session.ended')?.ts).toBe(endedAt);
  });

  it('emits session.ended without usage when token fields are absent', () => {
    const inputs = foldJobsTelemetryInputs(finish('RQ-B', { tokens_in: null, tokens_out: null, tokens_total: 9999 }) + '\n', NOW_MS);
    expect(inputs.map(i => i.kind)).toEqual(['session.ended']);
    expect(inputs[0]).toMatchObject({ agent: 'claude', outcome: 'success' });
  });

  it('requires both token fields for usage and never splits a total', () => {
    const inputs = foldJobsTelemetryInputs(finish('RQ-C', { tokens_in: 100, tokens_out: null, tokens_total: 900 }) + '\n', NOW_MS);
    expect(inputs.map(i => i.kind)).toEqual(['session.ended']);
  });

  it('maps exit codes to outcomes and skips finishes without a wall clock', () => {
    const inputs = foldJobsTelemetryInputs([
      finish('RQ-D', { exit_code: 1 }),
      finish('RQ-E', { exit_code: null }),
      finish('RQ-F', { wall_s: null }),
    ].join('\n') + '\n', NOW_MS);
    const endedFor = (id: string) => inputs.find(i => i.sessionId === id && i.kind === 'session.ended');
    expect(endedFor('RQ-D')).toMatchObject({ outcome: 'failure' });
    expect(endedFor('RQ-E')).toMatchObject({ outcome: 'abandoned' });
    expect(endedFor('RQ-F')).toBeUndefined();
    // No wall clock means no session.ended; the usage event still records.
    expect(inputs.filter(i => i.sessionId === 'RQ-F').map(i => i.kind)).toEqual(['usage']);
  });

  it('takes open evidence from OPEN outcome receipts and merge evidence only from MERGED', () => {
    // Outcome rows carry no lane; the job's launch supplies the agent.
    const inputs = foldJobsTelemetryInputs([
      launch('RQ-G'),
      outcome('RQ-G', 'OPEN', PR), outcome('RQ-G', 'MERGED', PR), outcome('RQ-G', 'CLOSED', PR),
    ].join('\n') + '\n', NOW_MS);
    expect(inputs.map(i => i.kind).sort()).toEqual(['pr.merged', 'pr.opened']);
    expect(inputs.every(i => i.agent === 'claude')).toBe(true);
  });

  it('treats a resolved publish row as merge evidence, never a fresh open', () => {
    const inputs = foldJobsTelemetryInputs(publish('RQ-H', PR, { state: 'MERGED' }) + '\n', NOW_MS);
    expect(inputs.map(i => i.kind)).toEqual(['pr.merged']);
  });

  it('keeps the earliest observation per job and PR', () => {
    const inputs = foldJobsTelemetryInputs([
      publish('RQ-I', PR, { ts: '2026-11-29T09:00:00.000Z' }),
      publish('RQ-I', PR, { ts: '2026-11-29T11:00:00.000Z' }),
    ].join('\n') + '\n', NOW_MS);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ kind: 'pr.opened', ts: '2026-11-29T09:00:00.000Z' });
  });

  it('attributes the launch model nearest at-or-before each finish', () => {
    const inputs = foldJobsTelemetryInputs([
      launch('RQ-J', { model: 'model-old', ts: '2026-11-29T08:00:00.000Z' }),
      launch('RQ-J', { model: 'model-new', ts: '2026-11-29T10:30:00.000Z' }),
      finish('RQ-J', { ts: '2026-11-29T09:00:00.000Z' }),
      finish('RQ-J', { ts: '2026-11-29T11:30:00.000Z' }),
    ].join('\n') + '\n', NOW_MS);
    const ended = inputs.filter(i => i.kind === 'session.ended');
    expect(ended).toHaveLength(2);
    expect(ended.find(e => e.ts === '2026-11-29T09:00:00.000Z')?.model).toBe('model-old');
    expect(ended.find(e => e.ts === '2026-11-29T11:30:00.000Z')?.model).toBe('model-new');
  });

  it('keeps finish evidence when the same row also carries open PR evidence', () => {
    const inputs = foldJobsTelemetryInputs(
      finish('RQ-K', { url: PR, state: 'OPEN' }) + '\n', NOW_MS);
    expect(inputs.map(i => i.kind).sort()).toEqual(['pr.opened', 'session.ended', 'usage']);
  });

  it('skips infrastructure rows, declined rows, lane-less jobs and future stamps', () => {
    const inputs = foldJobsTelemetryInputs([
      finish('RQ-BATCH-1', {}),
      line({ schema: 'phm-node-runner.v1', event: 'finish', job: 'RQ-NODE', lane: 'x', ts: TS, wall_s: 1, exit_code: 0 }),
      finish('RQ-L', { launched: false }),
      finish('RQ-M', { lane: 'unknown' }),
      finish('RQ-N', { ts: '2027-01-01T00:00:00.000Z' }),
      'not json',
    ].join('\n') + '\n', NOW_MS);
    expect(inputs).toEqual([]);
  });
});

describe('syncJobsTelemetry', () => {
  let directory: string;
  let runsDir: string;

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-telemetry-sync-')));
    runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    // The journal is per-worker state; start each test from an empty one.
    rmSync(metricsFile(), { force: true });
    rmSync(join(ashlrHome(), 'metrics'), { recursive: true, force: true });
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  const writeJobs = (text: string) => writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), text, { mode: 0o600 });
  const journal = () => readTelemetry().map(e => `${e.kind}:${e.sessionId}`);

  it('appends folded events to the real journal and dedups on rerun', async () => {
    writeJobs([launch('RQ-A'), finish('RQ-A'), publish('RQ-A', PR), outcome('RQ-A', 'MERGED', PR)].join('\n') + '\n');
    const first = await syncJobsTelemetry({ runsDir, now: NOW });
    expect(first).toMatchObject({ state: 'read', candidates: 4, fresh: 4, recorded: 4, deferred: 0 });
    expect(journal().sort()).toEqual([
      'pr.merged:RQ-A', 'pr.opened:RQ-A', 'session.ended:RQ-A', 'usage:RQ-A',
    ]);
    const second = await syncJobsTelemetry({ runsDir, now: NOW });
    expect(second).toMatchObject({ state: 'read', candidates: 4, fresh: 0, recorded: 0 });
    expect(readTelemetry()).toHaveLength(4);
  });

  it('respects the per-pass cap and drains on later passes', async () => {
    // Tokenless finishes fold to one session.ended each.
    writeJobs(['RQ-1', 'RQ-2', 'RQ-3'].map(id => finish(id, { tokens_in: null, tokens_out: null })).join('\n') + '\n');
    const first = await syncJobsTelemetry({ runsDir, now: NOW, maxPerPass: 2 });
    expect(first).toMatchObject({ candidates: 3, fresh: 3, recorded: 2, deferred: 1 });
    const second = await syncJobsTelemetry({ runsDir, now: NOW, maxPerPass: 2 });
    expect(second).toMatchObject({ fresh: 1, recorded: 1, deferred: 0 });
    expect(readTelemetry()).toHaveLength(3);
  });

  it('skips the pass when the journal cannot be read rather than risking duplicates', async () => {
    writeJobs(finish('RQ-A', {}) + '\n');
    const out = await syncJobsTelemetry({
      runsDir, now: NOW, readEvents: () => { throw new Error('journal too large'); },
    });
    expect(out).toMatchObject({ state: 'read', reason: 'telemetry-unreadable', recorded: 0, journalEvents: 0 });
    expect(readTelemetry()).toHaveLength(0);
  });

  it('stops the pass on an append failure and keeps what was written', async () => {
    writeJobs(['RQ-1', 'RQ-2'].map(id => finish(id, { tokens_in: null, tokens_out: null })).join('\n') + '\n');
    let calls = 0;
    const out = await syncJobsTelemetry({
      runsDir, now: NOW,
      record: (input) => { calls += 1; if (calls === 2) throw new Error('disk full'); return input as never; },
    });
    expect(out).toMatchObject({ state: 'read', recorded: 1, deferred: 1, reason: 'append-failed' });
  });

  it('reports a missing jobs ledger without writing', async () => {
    const out = await syncJobsTelemetry({ runsDir, now: NOW });
    expect(out).toMatchObject({ state: 'missing', candidates: 0, recorded: 0 });
    expect(readTelemetry()).toHaveLength(0);
  });

  it('accepts injected ledger text and a pre-aborted signal writes nothing', async () => {
    const injected = await syncJobsTelemetry({ runsDir, now: NOW, jobsText: finish('RQ-A', {}) + '\n' });
    expect(injected).toMatchObject({ state: 'read', candidates: 2, recorded: 2 });
    const aborted = new AbortController();
    aborted.abort();
    const skipped = await syncJobsTelemetry({ runsDir, now: NOW, jobsText: finish('RQ-B', {}) + '\n', signal: aborted.signal });
    expect(skipped).toMatchObject({ state: 'read', candidates: 0, recorded: 0 });
  });

  it('honors the default per-pass cap constant', () => {
    expect(TELEMETRY_SYNC_MAX_PER_PASS).toBeGreaterThan(0);
  });
});
