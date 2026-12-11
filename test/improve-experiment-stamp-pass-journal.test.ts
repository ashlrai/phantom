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
  dir = await mkdtemp(join(tmpdir(), 'phm-experiment-stamp-journal-'));
  journalPath = join(dir, 'metrics', 'improve-experiment-stamp.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function plan(over: Partial<ExperimentStampPlan> = {}): ExperimentStampPlan {
  return {
    schema: EXPERIMENT_STAMP_PLAN_SCHEMA,
    experiments: [
      { id: 'exp-a', kind: 'routing', state: 'canary', candidatePermille: 100, jobSurface: true },
      { id: 'exp-b', kind: 'prompt', state: 'expanded', candidatePermille: 250, jobSurface: true },
    ],
    noJobSurfaceExperiments: 0,
    counts: { lines: 120, candidates: 40, stamped: 5, alreadyLabeled: 30, executed: 2, running: 1, noArm: 0 },
    edits: [],
    editsTruncated: false,
    ...over,
  };
}

/** A fully-read pass that planned and applied — the healthy baseline. */
function pass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: EXPERIMENT_STAMP_SCHEMA,
    applied: true,
    attempts: 1,
    journalState: 'read',
    journalPath: '/x/improve/experiments.jsonl',
    queueState: 'read',
    queuePath: '/x/queue/router-queue.md',
    jobsState: 'read',
    jobsPath: '/x/metrics/jobs.jsonl',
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
  it('journals a healthy pass as an ok heartbeat row with tallies and read states', async () => {
    appendExperimentStampPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok', signals: [],
    });
    const detail = row!['detail'] as string;
    expect(detail).toContain('journal=read');
    expect(detail).toContain('queue=read');
    expect(detail).toContain('jobs=read');
    expect(detail).toContain('live=2');
    expect(detail).toContain('attempts=1');
    expect(detail).toContain('applied=true');
    expect(detail).toContain('lines=120');
    expect(detail).toContain('stamped=5');
    expect(detail).toContain('labeled=30');
    expect(detail).toContain('executed=2');
    expect(detail).toContain('editsTrunc=false');
    expect(detail).toContain('noSurface=0');
  });

  it('journals the designed-absence early return as a clean heartbeat with plan=none', async () => {
    // journalState 'missing' — no experiment journal, no live exposure:
    // the pass returns before touching the queue or jobs ledger.
    appendExperimentStampPass(pass({
      journalState: 'missing',
      queueState: 'not-read',
      jobsState: 'not-read',
      liveExperiments: 0,
      applied: false,
      attempts: 0,
      plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    const detail = row!['detail'] as string;
    expect(detail).toContain('journal=missing');
    expect(detail).toContain('queue=not-read');
    expect(detail).toContain('plan=none');
  });

  it('signals a corrupt verified-chain journal read', async () => {
    appendExperimentStampPass(pass({
      journalState: 'corrupt',
      queueState: 'not-read',
      jobsState: 'not-read',
      liveExperiments: 0,
      applied: false,
      attempts: 0,
      plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-journal-corrupt'] });
  });

  it('signals degraded queue and jobs reads but never their designed-absence states', async () => {
    appendExperimentStampPass(pass({
      queueState: 'unreadable',
      jobsState: 'too-large',
      applied: false,
      attempts: 1,
      plan: null,
    }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-unreadable', 'src-jobs-too-large']);

    // A missing queue is the designed absence (no queued work) — detail
    // only, no signal; a not-read jobs ledger means the pass stopped
    // before that read, never a failure.
    await rm(journalPath);
    appendExperimentStampPass(pass({
      queueState: 'missing',
      jobsState: 'not-read',
      applied: false,
      attempts: 1,
      plan: null,
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue=missing');
    expect(row!['detail']).toContain('jobs=not-read');
  });

  it('treats a missing jobs ledger as the designed absence the sync accepts', async () => {
    // With no jobs.jsonl there is no recorded dispatch, so the executed
    // set is honestly empty — the pass plans and stamps regardless.
    appendExperimentStampPass(pass({ jobsState: 'missing' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs=missing');
    expect(row!['detail']).toContain('stamped=5');
  });

  it('signals an apply that exhausted its queue-changed retries', async () => {
    appendExperimentStampPass(pass({
      applied: false,
      attempts: 3,
      error: 'queue-changed',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['apply-exhausted'] });
    expect(row!['detail']).toContain('error=queue-changed');
    expect(row!['detail']).toContain('attempts=3');
  });

  it('journals every adverse input read on one row in a stable order', async () => {
    appendExperimentStampPass(pass({
      journalState: 'too-large',
      queueState: 'not-file',
      jobsState: 'unreadable',
      liveExperiments: 0,
      applied: false,
      attempts: 0,
      plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-journal-too-large', 'src-queue-not-file', 'src-jobs-unreadable']);
  });

  it('treats jobsState error as the not-reached sentinel, never a jobs-ledger failure', async () => {
    // jobsState starts 'error' and is only overwritten after the queue
    // reads 'read' — a pass that broke at the queue read reports
    // jobsState:'error' without ever attempting the jobs tail. The
    // queue signal names the failure; a phantom src-jobs-error would
    // claim a jobs-ledger read that never happened.
    appendExperimentStampPass(pass({
      queueState: 'unreadable',
      jobsState: 'error',
      applied: false,
      attempts: 1,
      plan: null,
    }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-unreadable']);
    expect(row!['detail']).toContain('jobs=error');

    // The designed-absence queue: live exposure, no queue file — the
    // pass breaks before the jobs read and the row stays a clean
    // heartbeat (queue=missing is a designed absence, jobs=error is
    // the sentinel, not a failure).
    await rm(journalPath);
    appendExperimentStampPass(pass({
      queueState: 'missing',
      jobsState: 'error',
      applied: false,
      attempts: 1,
      plan: null,
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue=missing');
    expect(row!['detail']).toContain('jobs=error');
  });

  it('keeps editsTruncated and jobsTruncated as detail, never signals', async () => {
    appendExperimentStampPass(pass({
      jobsTruncated: true,
      plan: plan({ editsTruncated: true }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobsTrunc=true');
    expect(row!['detail']).toContain('editsTrunc=true');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendExperimentStampPass(pass({ error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
    expect((row!['detail'] as string).length).toBeLessThanOrEqual(400);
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
