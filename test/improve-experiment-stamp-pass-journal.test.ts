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

/** A fully-allocated pass over live exposure — the healthy baseline. */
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
    liveExperiments: 2,
    jobsTruncated: false,
    plan: {
      schema: EXPERIMENT_STAMP_PLAN_SCHEMA,
      experiments: [
        { id: 'exp-a', kind: 'routing', state: 'canary', candidatePermille: 500 },
        { id: 'exp-b', kind: 'prompt', state: 'expanded', candidatePermille: 250 },
      ],
      counts: { lines: 40, candidates: 12, stamped: 9, alreadyLabeled: 2, executed: 1, running: 0, noArm: 0 },
      edits: [],
      editsTruncated: false,
    },
    ...over,
  };
}

/** A pass that ended before live exposure — the designed-absence baseline. */
function quietPass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return pass({
    applied: false,
    attempts: 0,
    liveExperiments: 0,
    plan: null,
    queueState: 'not-read',
    jobsState: 'not-read',
    ...over,
  });
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentStampPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendExperimentStampPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('live=2');
    expect(row!['detail']).toContain('cand=12');
    expect(row!['detail']).toContain('stamped=9');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('journal:read');
    expect(row!['detail']).toContain('queue:read');
    expect(row!['detail']).toContain('jobs:read');
  });

  it('journals the designed absences — missing journal/queue and not-read queue/jobs — without signalling them', async () => {
    appendExperimentStampPass(quietPass({ journalState: 'missing' }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal:missing');
    expect(row!['detail']).toContain('queue:not-read');
    expect(row!['detail']).toContain('jobs:not-read');

    await rm(journalPath);
    appendExperimentStampPass(quietPass({ queueState: 'missing' }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue:missing');
  });

  it('signals every adverse experiment-journal state but never its missing designed absence', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large', 'corrupt'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(quietPass({ journalState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-journal-${state}`]);
    }
  });

  it('signals adverse queue states but never missing or not-read', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large', 'error'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({ queueState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-queue-${state}`]);
    }
  });

  it('signals every jobs-ledger state but read and not-read — a missing outcome ledger blinds the executed-set guard', async () => {
    for (const state of ['missing', 'unreadable', 'not-file', 'too-large', 'error'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({ jobsState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-jobs-${state}`]);
    }
  });

  it('marks a truncated jobs tail in the detail without signalling it', async () => {
    appendExperimentStampPass(pass({ jobsTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobsTrunc=true');
  });

  it('signals no-arm candidates and edits-truncated plans', async () => {
    const plan = pass().plan!;
    appendExperimentStampPass(pass({
      plan: { ...plan, counts: { ...plan.counts, noArm: 2 }, editsTruncated: true },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['no-arm', 'edits-truncated']);
  });

  it('does not signal a zero-stamped steady state — every candidate already labeled or dispatched is correct allocation', async () => {
    const plan = pass().plan!;
    appendExperimentStampPass(pass({
      plan: { ...plan, counts: { ...plan.counts, candidates: 3, stamped: 0, alreadyLabeled: 2, executed: 1 } },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('stamped=0');
  });

  it('journals a reported error as an error row with pass-error and no measured tallies', async () => {
    appendExperimentStampPass(pass({
      applied: false,
      error: 'queue-changed',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('error=queue-changed');
    // The plan's tallies describe a write that never landed — they must
    // not print as measured allocation.
    expect(row!['detail']).not.toContain('stamped=9');
    // The source states the pass did complete still ride the row.
    expect(row!['detail']).toContain('journal:read');
  });

  it('orders pass-level and source signals deterministically', async () => {
    appendExperimentStampPass(pass({
      error: 'queue-changed',
      journalState: 'corrupt',
      queueState: 'unreadable',
      jobsState: 'missing',
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual([
      'pass-error',
      'src-journal-corrupt',
      'src-queue-unreadable',
      'src-jobs-missing',
    ]);
    expect(row).toMatchObject({ state: 'error' });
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
