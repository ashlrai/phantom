import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExperimentStampPlan, ExperimentStampResult } from '../src/core/improve/experiment-stamp.js';
import {
  appendExperimentStampPass,
  appendExperimentStampPassError,
  experimentStampPassJournalPath,
  EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/experiment-stamp-pass-journal.js';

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
    schema: 'improve.experiment-stamp-plan.v1',
    experiments: [{ id: 'exp-1', kind: 'routing', state: 'canary', candidatePermille: 50 }],
    counts: {
      lines: 10, candidates: 6, stamped: 4, alreadyLabeled: 2,
      executed: 1, running: 1, noArm: 0, ...over,
    },
    edits: [],
    editsTruncated,
  };
}

function pass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: 'improve.experiment-stamp.v1',
    applied: true,
    attempts: 1,
    journalState: 'read',
    journalPath: '/ashlr/improve/experiments.jsonl',
    queueState: 'read',
    queuePath: '/runs/queue/router-queue.md',
    jobsState: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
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
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendExperimentStampPass(pass(), { journalPath, now: new Date('2026-12-11T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-11T10:00:00.000Z', state: 'ok', signals: [],
    });
    expect(row!['detail']).toContain('live=1');
    expect(row!['detail']).toContain('stamped=4');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('src=journal:read');
    expect(row!['detail']).toContain('queue:read');
    expect(row!['detail']).toContain('jobs:read');
  });

  it('journals the designed-absence pass — no live exposure — as a clean heartbeat', async () => {
    appendExperimentStampPass(pass({
      applied: false, liveExperiments: 0, plan: null,
      journalState: 'missing', queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('live=0');
    expect(row!['detail']).toContain('journal:missing');
    expect(row!['detail']).toContain('queue:not-read');
    expect(row!['detail']).not.toContain('cand=');
  });

  it('marks a truncated jobs tail in the detail without signalling it', async () => {
    appendExperimentStampPass(pass({ jobsTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs:read+T');
  });

  it('signals degraded experiment-journal reads but not a missing one', async () => {
    for (const state of ['corrupt', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({
        journalState: state, liveExperiments: 0, plan: null,
        queueState: 'not-read', jobsState: 'not-read',
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-journal-${state}`]);
    }
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({
      journalState: 'missing', liveExperiments: 0, plan: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
  });

  it('signals degraded queue reads but not a missing or unreached one', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large', 'error'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({ queueState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-queue-${state}`]);
    }
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({ queueState: 'missing' }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue:missing');
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({ queueState: 'not-read' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual([]);
  });

  it('signals degraded jobs-tail reads but not a missing or unreached one', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large', 'error'] as const) {
      await rm(journalPath, { force: true });
      appendExperimentStampPass(pass({ jobsState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-jobs-${state}`]);
    }
    // 'missing' is a designed absence — the jobs tail is secondary dedup
    // evidence, so an absent ledger never signals.
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({ jobsState: 'missing' }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs:missing');
    await rm(journalPath, { force: true });
    appendExperimentStampPass(pass({ jobsState: 'not-read' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual([]);
  });

  it('signals arm draws that resolved none despite live exposure', async () => {
    appendExperimentStampPass(pass({ plan: plan({ noArm: 2 }) }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['arm-none-drawn'] });
    expect(row!['detail']).toContain('noarm=2');
  });

  it('keeps the editsTruncated cap detail-only — bounded loss by design', async () => {
    appendExperimentStampPass(pass({ plan: plan({}, true) }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('editCap=true');
  });

  it('journals a reported apply exhaustion as an error row led by the error text', async () => {
    appendExperimentStampPass(pass({
      applied: false, error: 'queue-changed', attempts: 4,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('error=queue-changed');
    expect(row!['detail']).toContain('att=4');
    expect(row!['detail']).toContain('src=journal:read');
  });

  it('collects pass-error ahead of source signals in a fixed order', async () => {
    appendExperimentStampPass(pass({
      error: 'queue-changed', journalState: 'corrupt', queueState: 'unreadable', jobsState: 'too-large',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error' });
    expect(row!['signals']).toEqual(['pass-error', 'src-journal-corrupt', 'src-queue-unreadable', 'src-jobs-too-large']);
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
    appendExperimentStampPassError('module blew up: nope', { journalPath, now: new Date('2026-12-11T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-11T10:00:00.000Z', state: 'error',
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
