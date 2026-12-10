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

/** A completed pass over live exposure with readable sources — the common case. */
function stamped(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: 'improve.experiment-stamp.v1',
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
    plan: {
      schema: 'improve.experiment-stamp-plan.v1',
      experiments: [{ id: 'exp-1', kind: 'routing', state: 'canary', candidatePermille: 250 }],
      counts: { lines: 12, candidates: 6, stamped: 4, alreadyLabeled: 1, executed: 1, running: 1, noArm: 0 },
      edits: [],
      editsTruncated: false,
    },
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentStampPass', () => {
  it('journals a healthy stamping pass as an ok heartbeat row with tallies and source states', async () => {
    appendExperimentStampPass(stamped(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('queue=read');
    expect(row!['detail']).toContain('jobs=read');
    expect(row!['detail']).toContain('live=1');
    expect(row!['detail']).toContain('attempts=1');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('stamped=4');
    expect(row!['detail']).toContain('cand=6');
  });

  it('journals a designed absence — no registered experiments — as a clean row', async () => {
    appendExperimentStampPass(stamped({
      journalState: 'missing', queueState: 'not-read', jobsState: 'not-read',
      liveExperiments: 0, plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=missing');
    expect(row!['detail']).toContain('live=0');
    // No plan means no plan tallies — never zeroed.
    expect(row!['detail']).not.toContain('stamped=');
  });

  it('signals a corrupt experiment journal — unverifiable exposure stamps nothing', async () => {
    appendExperimentStampPass(stamped({
      journalState: 'corrupt', queueState: 'not-read', jobsState: 'not-read',
      liveExperiments: 0, plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-journal-corrupt'] });
    expect(row!['detail']).toContain('journal=corrupt');
  });

  it.each(['unreadable', 'not-file', 'too-large'] as const)('signals an experiment journal %s read', async (state) => {
    appendExperimentStampPass(stamped({
      journalState: state, queueState: 'not-read', jobsState: 'not-read',
      liveExperiments: 0, plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: [`src-journal-${state}`] });
  });

  it('never signals journal=missing — the designed first-run absence', async () => {
    appendExperimentStampPass(stamped({
      journalState: 'missing', queueState: 'not-read', jobsState: 'not-read',
      liveExperiments: 0, plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).not.toContain('src-journal-missing');
  });

  it.each(['unreadable', 'not-file', 'too-large', 'error'] as const)('signals a queue %s read — the stamp write surface went dark', async (state) => {
    appendExperimentStampPass(stamped({
      queueState: state, jobsState: 'not-read', plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: [`src-queue-${state}`] });
  });

  it('signals a jobs ledger read failure only when the pass reached the jobs read', async () => {
    // queueState 'read' means the jobs tail ran — an adverse jobs state is real evidence.
    appendExperimentStampPass(stamped({ jobsState: 'unreadable', plan: null }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-jobs-unreadable'] });
    expect(row!['detail']).toContain('jobs=unreadable');
  });

  it('suppresses the jobs signal when the queue read failed first — the unreached sentinel is not ledger evidence', async () => {
    // syncExperimentStamps leaves jobsState at its 'error' initializer when
    // the queue read fails before the jobs tail runs; blaming the ledger
    // would misattribute a queue failure.
    appendExperimentStampPass(stamped({
      queueState: 'unreadable', jobsState: 'error', plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-unreadable']);
    expect(row!['detail']).toContain('jobs=error');
  });

  it('never signals queue or jobs missing/not-read — designed absences', async () => {
    appendExperimentStampPass(stamped({
      queueState: 'missing', jobsState: 'not-read', plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
  });

  it('emits every reported adverse signal in stable journal-queue-jobs order', async () => {
    // The live sync cannot produce this combination today — an adverse
    // journal read returns before the queue/jobs reads, an adverse
    // queue read leaves jobsState at its unreached sentinel, and an
    // adverse jobs read requires queueState 'read' — but the classifier
    // records whatever the result reports, so a future result shape or
    // contract drift still folds honestly. The jobs cell stays
    // suppressed here because the queue read never succeeded — the
    // unreached sentinel is not ledger evidence.
    appendExperimentStampPass(stamped({
      journalState: 'unreadable', queueState: 'not-file', jobsState: 'error', plan: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-journal-unreadable', 'src-queue-not-file']);
  });

  it('journals a reported apply failure as an error row with pass-error and bounded error text', async () => {
    appendExperimentStampPass(stamped({
      applied: false, attempts: 3, error: 'queue-changed: the stamped queue kept moving under ready.lock',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('error=queue-changed');
    // The plan tallies were genuinely measured before the apply failed — they print.
    expect(row!['detail']).toContain('stamped=4');
  });

  it('marks a pass with only source signals degraded, never error', async () => {
    appendExperimentStampPass(stamped({ jobsState: 'too-large', plan: null }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-jobs-too-large'] });
  });

  it('keeps jobsTruncated and editsTruncated as detail-only bounded-loss evidence', async () => {
    appendExperimentStampPass(stamped({
      jobsTruncated: true,
      plan: {
        schema: 'improve.experiment-stamp-plan.v1',
        experiments: [],
        counts: { lines: 40, candidates: 30, stamped: 0, alreadyLabeled: 0, executed: 0, running: 0, noArm: 0 },
        edits: [],
        editsTruncated: true,
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs=read+T');
    expect(row!['detail']).toContain('editsTrunc=true');
  });

  it('scrubs secret-shaped text that reaches the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendExperimentStampPass(stamped({ error: `apply failed near ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendExperimentStampPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendExperimentStampPassError('syncExperimentStamps blew up: EACCES', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('syncExperimentStamps blew up');
    // The pass never measured anything — no tallies, unknown never zeroed.
    expect(row!['detail']).not.toContain('live=');
    expect(row!['detail']).not.toContain('journal=');
  });
});

describe('experimentStampPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(experimentStampPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE));
  });
});
