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
  type ExperimentStampPlan,
  type ExperimentStampResult,
} from '../src/core/improve/experiment-stamp.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-exp-stamp-journal-'));
  journalPath = join(dir, 'metrics', 'improve-experiment-stamp.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function plan(over: Partial<ExperimentStampPlan['counts']> = {}, editsTruncated = false): ExperimentStampPlan {
  return {
    schema: EXPERIMENT_STAMP_PLAN_SCHEMA,
    experiments: [{ id: 'exp-1', kind: 'routing', state: 'canary', candidatePermille: 50 }],
    counts: {
      lines: 10, candidates: 6, stamped: 4, alreadyLabeled: 2, executed: 0, running: 1, noArm: 0,
      ...over,
    },
    edits: [],
    editsTruncated,
  };
}

function pass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: EXPERIMENT_STAMP_SCHEMA,
    applied: true,
    attempts: 1,
    journalState: 'read',
    journalPath: join(dir, 'improve', 'experiments.jsonl'),
    queueState: 'read',
    queuePath: join(dir, 'queue', 'router-queue.md'),
    jobsState: 'read',
    jobsPath: join(dir, 'metrics', 'jobs.jsonl'),
    liveExperiments: 1,
    jobsTruncated: false,
    plan: plan(),
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentStampPass', () => {
  it('journals a healthy applied pass as an ok heartbeat row with states and tallies', async () => {
    appendExperimentStampPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('queue=read');
    expect(row!['detail']).toContain('jobs=read');
    expect(row!['detail']).toContain('live=1');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('stamped=4');
    expect(row!['detail']).toContain('labeled=2');
  });

  it('journals the designed absences with no signals', async () => {
    // No live exposure: the pass stops before touching queue or jobs.
    appendExperimentStampPass(pass({
      applied: false, attempts: 0, liveExperiments: 0, plan: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('live=0');
    expect(row!['detail']).toContain('queue=not-read');

    // Missing experiment journal — no registered experiments at all.
    await rm(journalPath);
    appendExperimentStampPass(pass({
      applied: false, attempts: 0, liveExperiments: 0, plan: null,
      journalState: 'missing', queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=missing');

    // Missing queue/jobs under live exposure are each channel's designed
    // absence — 'missing' never signals.
    await rm(journalPath);
    appendExperimentStampPass(pass({
      queueState: 'missing', jobsState: 'missing',
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue=missing');
    expect(row!['detail']).toContain('jobs=missing');

    // A truncated jobs tail marks +T in detail without signalling — the
    // bounded read clipping older bytes is normal on a busy fleet.
    await rm(journalPath);
    appendExperimentStampPass(pass({
      jobsTruncated: true,
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs=read+T');
  });

  it('signals the experiment journal adverse states but never missing', async () => {
    appendExperimentStampPass(pass({
      applied: false, attempts: 0, liveExperiments: 0, plan: null,
      journalState: 'corrupt', queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-journal-corrupt']);
    expect(row!['detail']).toContain('journal=corrupt');

    await rm(journalPath);
    appendExperimentStampPass(pass({
      journalState: 'too-large',
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-journal-too-large']);
  });

  it('signals queue and jobs ledger adverse states in source order', async () => {
    appendExperimentStampPass(pass({
      queueState: 'unreadable', jobsState: 'not-file',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-queue-unreadable', 'src-jobs-not-file']);
  });

  it('signals apply-failed when the rewrite exhausted its attempts', async () => {
    appendExperimentStampPass(pass({
      applied: false, attempts: 4, error: 'queue-changed',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['apply-failed']);
    expect(row!['detail']).toContain('error=queue-changed');
    expect(row!['detail']).toContain('attempts=4');
  });

  it('keeps editsTruncated and noArm as detail, never signals', async () => {
    appendExperimentStampPass(pass({
      plan: plan({ noArm: 2 }, true),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('noArm=2');
    expect(row!['detail']).toContain('editsTruncated=true');
  });

  it('tolerates a partial result the daemon tests stub', async () => {
    // The tick-sync suite mocks a three-field result; the journal must
    // still write a clean row rather than throw on unreported fields.
    appendExperimentStampPass({
      journalState: 'read', queueState: 'read', jobsState: 'read',
    } as ExperimentStampResult, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).not.toContain('live=');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendExperimentStampPass(pass({ error: `saw ${token}` }), { journalPath });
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
