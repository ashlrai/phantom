import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendExperimentPassError,
  appendExperimentPolicyApplyPass,
  appendExperimentStampPass,
  EXPERIMENT_PASS_NAMES,
  experimentPassJournalPath,
  experimentPassJournalRelative,
} from '../src/core/improve/experiment-pass-journal.js';
import type { ExperimentPassName } from '../src/core/improve/experiment-pass-journal.js';
import type { ExperimentStampResult } from '../src/core/improve/experiment-stamp.js';
import type { ExperimentPolicyApplyResult } from '../src/core/improve/experiment-policy-apply.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-experiment-pass-journal-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function stampPass(over: Partial<ExperimentStampResult> = {}): ExperimentStampResult {
  return {
    schema: 'improve.experiment-stamp.v1',
    applied: true,
    attempts: 1,
    journalState: 'read',
    journalPath: '/home/.ashlr/improve/experiments.jsonl',
    queueState: 'read',
    queuePath: '/runs/queue/router-queue.md',
    jobsState: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    liveExperiments: 2,
    jobsTruncated: false,
    plan: {
      schema: 'improve.experiment-stamp-plan.v1',
      experiments: [],
      noJobSurfaceExperiments: 0,
      counts: { lines: 10, candidates: 4, stamped: 3, alreadyLabeled: 1, executed: 0, running: 1, noArm: 0 },
      edits: [],
      editsTruncated: false,
    },
    ...over,
  };
}

function applyPass(over: Partial<ExperimentPolicyApplyResult> = {}): ExperimentPolicyApplyResult {
  return {
    schema: 'improve.experiment-policy-apply.v1',
    applied: true,
    journalState: 'read',
    journalPath: '/home/.ashlr/improve/experiments.jsonl',
    storeState: 'read',
    storePath: '/home/.ashlr/improve/policy-documents.jsonl',
    storeCorrupt: 0,
    queueState: 'read',
    queuePath: '/runs/queue/router-queue.md',
    jobsState: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    jobsTruncated: false,
    livePromptExperiments: 1,
    liveExperiments: 2,
    plan: {
      schema: 'improve.experiment-policy-apply-plan.v1',
      experiments: [],
      counts: {
        lines: 10, running: 0, labeled: 3, foreignExperiment: 0, badArm: 0, executed: 1,
        policyDefault: 1, policyUnknown: 0, policyMismatch: 0, policyInvalid: 0, planned: 1,
      },
      overlays: [],
      overlaysTruncated: false,
    },
    files: { applied: 1, alreadyApplied: 0, promptMissing: 0, promptUnsafe: 0, promptTooLarge: 0, writeFailed: 0 },
    ...over,
  };
}

async function rowsFor(name: ExperimentPassName): Promise<Array<Record<string, unknown>>> {
  const path = experimentPassJournalPath(name, dir);
  return (await readFile(path, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentStampPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendExperimentStampPass(stampPass(), { runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rowsFor('experiment-stamp');
    expect(row).toMatchObject({ v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok', signals: [] });
    expect(row!['detail']).toContain('live=2');
    expect(row!['detail']).toContain('stamped=3');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('src=journal:read queue:read jobs:read');
  });

  it('signals an unverifiable experiment journal while unreached sources stay quiet', async () => {
    appendExperimentStampPass(stampPass({
      journalState: 'corrupt', queueState: 'not-read', jobsState: 'not-read',
      liveExperiments: 0, applied: false, attempts: 0, plan: null,
    }), { runsDir: dir });
    const [row] = await rowsFor('experiment-stamp');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-journal-corrupt']);
    expect(row!['detail']).toContain('journal:corrupt');
    expect(row!['detail']).not.toContain('src-jobs');
  });

  it('signals a missing jobs ledger — the executed-set evidence is dark, not designed', async () => {
    appendExperimentStampPass(stampPass({ jobsState: 'missing' }), { runsDir: dir });
    const [row] = await rowsFor('experiment-stamp');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-jobs-missing']);
    expect(row!['detail']).toContain('jobs:missing');
  });

  it('keeps a missing queue a designed absence while degraded reads signal', async () => {
    appendExperimentStampPass(stampPass({ queueState: 'missing' }), { runsDir: dir });
    const [missing] = await rowsFor('experiment-stamp');
    expect(missing).toMatchObject({ state: 'ok', signals: [] });
    expect(missing!['detail']).toContain('queue:missing');

    await rm(experimentPassJournalPath('experiment-stamp', dir));
    appendExperimentStampPass(stampPass({ queueState: 'unreadable' }), { runsDir: dir });
    const [unreadable] = await rowsFor('experiment-stamp');
    expect(unreadable).toMatchObject({ state: 'degraded' });
    expect(unreadable!['signals']).toEqual(['src-queue-unreadable']);
  });

  it('journals a designed absence — no live exposure — as an ok heartbeat', async () => {
    appendExperimentStampPass(stampPass({
      journalState: 'missing', queueState: 'not-read', jobsState: 'not-read',
      liveExperiments: 0, applied: false, attempts: 0, plan: null,
    }), { runsDir: dir });
    const [row] = await rowsFor('experiment-stamp');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=journal:missing queue:not-read jobs:not-read');
  });

  it('journals a reported error with the carried error text and no tallies', async () => {
    appendExperimentStampPass(stampPass({ error: 'queue-changed' }), { runsDir: dir });
    const [row] = await rowsFor('experiment-stamp');
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('queue-changed');
    expect(row!['detail']).not.toContain('stamped=3');
  });
});

describe('appendExperimentPolicyApplyPass', () => {
  it('journals a healthy pass as an ok heartbeat row with apply tallies', async () => {
    appendExperimentPolicyApplyPass(applyPass(), { runsDir: dir });
    const [row] = await rowsFor('experiment-policy-apply');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('live=2');
    expect(row!['detail']).toContain('livePrompt=1');
    expect(row!['detail']).toContain('planned=1');
    expect(row!['detail']).toContain('fApplied=1');
    expect(row!['detail']).toContain('src=journal:read store:read queue:read jobs:read');
  });

  it('signals a missing store only while live prompt experiments need it', async () => {
    // Live prompt exposure + absent store: every arm resolution is 'unknown'.
    appendExperimentPolicyApplyPass(applyPass({ storeState: 'missing' }), { runsDir: dir });
    const [live] = await rowsFor('experiment-policy-apply');
    expect(live).toMatchObject({ state: 'degraded' });
    expect(live!['signals']).toEqual(['src-store-missing']);

    // No live prompt experiment: the store is never consulted — designed.
    await rm(experimentPassJournalPath('experiment-policy-apply', dir));
    appendExperimentPolicyApplyPass(applyPass({ storeState: 'missing', livePromptExperiments: 0, liveExperiments: 0, plan: null, files: null }), { runsDir: dir });
    const [idle] = await rowsFor('experiment-policy-apply');
    expect(idle).toMatchObject({ state: 'ok', signals: [] });
    expect(idle!['detail']).toContain('store:missing');
  });

  it('signals adverse store and journal reads', async () => {
    appendExperimentPolicyApplyPass(applyPass({ storeState: 'unreadable' }), { runsDir: dir });
    const [store] = await rowsFor('experiment-policy-apply');
    expect(store).toMatchObject({ state: 'degraded' });
    expect(store!['signals']).toEqual(['src-store-unreadable']);

    await rm(experimentPassJournalPath('experiment-policy-apply', dir));
    appendExperimentPolicyApplyPass(applyPass({ journalState: 'corrupt', queueState: 'not-read', jobsState: 'not-read', storeState: 'read' }), { runsDir: dir });
    const [journal] = await rowsFor('experiment-policy-apply');
    expect(journal!['signals']).toEqual(['src-journal-corrupt']);
  });

  it('signals write-failed when planned prompt-overlay writes throw', async () => {
    appendExperimentPolicyApplyPass(applyPass({
      files: { applied: 1, alreadyApplied: 0, promptMissing: 0, promptUnsafe: 0, promptTooLarge: 0, writeFailed: 2 },
    }), { runsDir: dir });
    const [row] = await rowsFor('experiment-policy-apply');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['write-failed']);
    expect(row!['detail']).toContain('fWriteFailed=2');
    expect(row!['detail']).toContain('src=journal:read store:read queue:read jobs:read');
  });

  it('keeps per-file prompt conditions and a clean write tally signal-free', async () => {
    appendExperimentPolicyApplyPass(applyPass({
      files: { applied: 0, alreadyApplied: 1, promptMissing: 2, promptUnsafe: 1, promptTooLarge: 1, writeFailed: 0 },
    }), { runsDir: dir });
    const [row] = await rowsFor('experiment-policy-apply');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('fWriteFailed=0');
  });

  it('signals write-failed alongside source signals when both occur', async () => {
    appendExperimentPolicyApplyPass(applyPass({
      storeState: 'unreadable',
      files: { applied: 0, alreadyApplied: 0, promptMissing: 0, promptUnsafe: 0, promptTooLarge: 0, writeFailed: 1 },
    }), { runsDir: dir });
    const [row] = await rowsFor('experiment-policy-apply');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['write-failed', 'src-store-unreadable']);
  });

  it('journals a reported runs-dir failure as pass-error', async () => {
    appendExperimentPolicyApplyPass(applyPass({
      error: 'runs-dir-invalid', journalState: 'missing', storeState: 'missing',
      queueState: 'not-read', jobsState: 'not-read', liveExperiments: 0, livePromptExperiments: 0,
      plan: null, files: null,
    }), { runsDir: dir });
    const [row] = await rowsFor('experiment-policy-apply');
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('runs-dir-invalid');
  });
});

describe('appendExperimentPassError', () => {
  it('journals a thrown pass as an error row under the named pass', async () => {
    appendExperimentPassError('experiment-policy-apply', 'module blew up: nope', {
      runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rowsFor('experiment-policy-apply');
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
    // The other pass's journal was never touched.
    await expect(readFile(experimentPassJournalPath('experiment-stamp', dir), 'utf8')).rejects.toThrow();
  });
});

describe('journal paths', () => {
  it('derives one improve-<job>.jsonl per pass under runsDir/metrics', () => {
    expect(EXPERIMENT_PASS_NAMES).toEqual(['experiment-stamp', 'experiment-policy-apply']);
    for (const name of EXPERIMENT_PASS_NAMES) {
      expect(experimentPassJournalRelative(name)).toBe(join('metrics', `improve-${name}.jsonl`));
      expect(experimentPassJournalPath(name, '/tmp/runs')).toBe(join('/tmp/runs', 'metrics', `improve-${name}.jsonl`));
    }
  });
});
