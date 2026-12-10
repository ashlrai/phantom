import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendExperimentStampPass,
  appendExperimentStampPassError,
  experimentStampPassJournalPath,
  EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/experiment-stamp-pass-journal.js';
import {
  EXPERIMENT_STAMP_PLAN_SCHEMA,
  EXPERIMENT_STAMP_SCHEMA,
} from '../src/core/improve/experiment-stamp.js';
import type { ExperimentStampResult } from '../src/core/improve/experiment-stamp.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-experiment-stamp-journal-'));
  journalPath = join(dir, 'metrics', 'improve-experiment-stamp.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: EXPERIMENT_STAMP_SCHEMA,
    applied: false,
    attempts: 0,
    journalState: 'read',
    journalPath: '/x/experiments.jsonl',
    queueState: 'not-read',
    queuePath: '/x/router-queue.md',
    jobsState: 'not-read',
    jobsPath: '/x/jobs.jsonl',
    liveExperiments: 0,
    jobsTruncated: false,
    plan: null,
    ...over,
  };
}

function planned(over: Partial<NonNullable<ExperimentStampResult['plan']>['counts']> = {}): NonNullable<ExperimentStampResult['plan']> {
  return {
    schema: EXPERIMENT_STAMP_PLAN_SCHEMA,
    experiments: [{ id: 'exp-1', kind: 'prompt', state: 'canary', candidatePermille: 250 }],
    counts: {
      lines: 40,
      candidates: 6,
      stamped: 4,
      alreadyLabeled: 1,
      executed: 1,
      running: 2,
      noArm: 0,
      ...over,
    },
    edits: [],
    editsTruncated: false,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentStampPass', () => {
  it('journals a healthy stamping pass as an ok heartbeat row with source states and tallies', async () => {
    appendExperimentStampPass(pass({
      applied: true,
      attempts: 1,
      queueState: 'read',
      jobsState: 'read',
      liveExperiments: 2,
      plan: planned(),
    }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('queue=read');
    expect(row!['detail']).toContain('jobs=read');
    expect(row!['detail']).toContain('live=2');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('candidates=6');
    expect(row!['detail']).toContain('stamped=4');
    expect(row!['detail']).toContain('alreadyLabeled=1');
    expect(row!['detail']).toContain('executed=1');
  });

  it('journals designed absences as clean rows — missing journal, not-read sources, missing jobs ledger, idle queue', async () => {
    // No experiment journal — the pass returns before touching queue/jobs.
    appendExperimentStampPass(pass({ journalState: 'missing' }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=missing');
    expect(row!['detail']).toContain('queue=not-read');

    // Live exposure verified, queue read, jobs ledger missing — the
    // designed empty executed set never signals.
    await rm(journalPath);
    appendExperimentStampPass(pass({
      queueState: 'read',
      jobsState: 'missing',
      liveExperiments: 1,
      plan: planned({ candidates: 0, stamped: 0 }),
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs=missing');
    expect(row!['detail']).toContain('candidates=0');
  });

  it('signals every adverse experiment-journal state', async () => {
    for (const state of ['corrupt', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({ journalState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-journal-${state}`]);
      expect(row!['detail']).toContain(`journal=${state}`);
    }
  });

  it('signals an absent or unreadable queue on a pass that reached it', async () => {
    for (const state of ['missing', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({
        queueState: state,
        jobsState: 'error',
        liveExperiments: 1,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-queue-${state}`]);
    }
    // The not-reached sentinels never signal: an aborted pass journals
    // nothing and the liveExperiments:0 early return leaves 'not-read'.
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({ queueState: 'error', jobsState: 'error', liveExperiments: 1 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue=error');
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({ queueState: 'not-read', jobsState: 'not-read' }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
  });

  it('signals adverse jobs-ledger reads but never the designed missing or sentinel states', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({
        queueState: 'read',
        jobsState: state,
        liveExperiments: 1,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-jobs-${state}`]);
    }
    // jobsState 'error' is the sync's not-reached sentinel (the queue
    // read failed first) — the src-queue signal already names the cause.
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({
      queueState: 'unreadable',
      jobsState: 'error',
      liveExperiments: 1,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-unreadable']);
  });

  it('journals a reported apply failure as an error row with pass-error and its measured tallies', async () => {
    appendExperimentStampPass(pass({
      error: 'queue-changed',
      attempts: 4,
      queueState: 'read',
      jobsState: 'read',
      liveExperiments: 1,
      plan: planned(),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('error=queue-changed');
    // The plan was computed before the swap failed — its tallies are
    // honest measurements, not the untrusted nulls a state:'error'
    // sync reports.
    expect(row!['detail']).toContain('candidates=6');
    expect(row!['detail']).toContain('stamped=4');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendExperimentStampPass(pass({ error: `saw ${token}`, attempts: 4, queueState: 'read', jobsState: 'read', liveExperiments: 1 }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendExperimentStampPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendExperimentStampPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
    expect(row!['detail']).not.toContain('journal=');
  });
});

describe('experimentStampPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(experimentStampPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE));
  });
});
