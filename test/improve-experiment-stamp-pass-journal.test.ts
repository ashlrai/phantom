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
import { EXPERIMENT_STAMP_PLAN_SCHEMA, EXPERIMENT_STAMP_SCHEMA } from '../src/core/improve/experiment-stamp.js';
import type { ExperimentStampPlan, ExperimentStampResult } from '../src/core/improve/experiment-stamp.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-experiment-stamp-journal-'));
  journalPath = join(dir, 'metrics', 'improve-experiment-stamp.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function plan(over: Partial<ExperimentStampPlan> = {}): ExperimentStampPlan {
  return {
    schema: EXPERIMENT_STAMP_PLAN_SCHEMA,
    experiments: [],
    noJobSurfaceExperiments: 0,
    counts: { lines: 40, candidates: 12, stamped: 9, alreadyLabeled: 2, executed: 1, running: 0, noArm: 0 },
    edits: [],
    editsTruncated: false,
    ...over,
  };
}

function pass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: EXPERIMENT_STAMP_SCHEMA,
    applied: true,
    attempts: 1,
    journalState: 'read',
    journalPath: join(dir, 'home', 'improve', 'experiments.jsonl'),
    queueState: 'read',
    queuePath: join(dir, 'queue', 'router-queue.md'),
    jobsState: 'read',
    jobsPath: join(dir, 'metrics', 'jobs.jsonl'),
    liveExperiments: 2,
    jobsTruncated: false,
    plan: plan(),
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentStampPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and the three source states', async () => {
    appendExperimentStampPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('live=2');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('stamped=9');
    expect(row!['detail']).toContain('src=journal:read queue:read jobs:read');
  });

  it('journals the no-live-exposure early return as a clean heartbeat — not-read sources never signal', async () => {
    // The common quiet case: no live experiments, the pass ends before
    // touching the queue or jobs ledger. Designed absence, not adverse.
    appendExperimentStampPass(pass({
      applied: false, attempts: 0, liveExperiments: 0, plan: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=journal:read queue:not-read jobs:not-read');
  });

  it('signals a corrupt experiment journal — unverifiable exposure stamps nothing', async () => {
    appendExperimentStampPass(pass({
      journalState: 'corrupt', liveExperiments: 0, plan: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-journal-corrupt']);
  });

  it('signals adverse queue and jobs reads but never missing or not-read', async () => {
    appendExperimentStampPass(pass({ queueState: 'unreadable', jobsState: 'too-large' }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-unreadable', 'src-jobs-too-large']);

    // 'missing' and 'not-read' are designed absences for both files.
    await rm(journalPath);
    appendExperimentStampPass(pass({ queueState: 'missing', jobsState: 'missing' }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });

    await rm(journalPath);
    appendExperimentStampPass(pass({ queueState: 'error', jobsState: 'not-file' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-error', 'src-jobs-not-file']);
  });

  it('never signals a missing experiment journal — a designed empty install', async () => {
    appendExperimentStampPass(pass({
      journalState: 'missing', liveExperiments: 0, plan: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=journal:missing');
  });

  it('signals a truncated jobs tail marker in detail without signalling it', async () => {
    appendExperimentStampPass(pass({ jobsTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs:read+T');
  });

  it('signals edits-truncated when the plan hit its per-pass edit cap', async () => {
    appendExperimentStampPass(pass({ plan: plan({ editsTruncated: true }) }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['edits-truncated'] });
    expect(row!['detail']).toContain('editsTrunc=true');
  });

  it('journals a reported apply error as an error row led by pass-error', async () => {
    appendExperimentStampPass(pass({ applied: false, error: 'queue-changed' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('error=queue-changed');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendExperimentStampPass(pass({ error: `apply saw ${token}` }), { journalPath });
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
  });
});

describe('experimentStampPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(experimentStampPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE));
  });
});
