import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendExperimentPolicyApplyPass,
  appendExperimentPolicyApplyPassError,
  experimentPolicyApplyPassJournalPath,
  EXPERIMENT_POLICY_APPLY_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/experiment-policy-apply-pass-journal.js';
import {
  EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA,
  EXPERIMENT_POLICY_APPLY_SCHEMA,
} from '../src/core/improve/experiment-policy-apply.js';
import type {
  ExperimentPolicyApplyFileCounts,
  ExperimentPolicyApplyPlan,
  ExperimentPolicyApplyResult,
} from '../src/core/improve/experiment-policy-apply.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-experiment-policy-apply-journal-'));
  journalPath = join(dir, 'metrics', 'improve-experiment-policy-apply.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function counts(over: Partial<ExperimentPolicyApplyPlan['counts']> = {}): ExperimentPolicyApplyPlan['counts'] {
  return {
    lines: 40, running: 1, labeled: 6, foreignExperiment: 1, badArm: 0, executed: 2,
    policyDefault: 1, policyUnknown: 0, policyMismatch: 0, policyInvalid: 0, planned: 3,
    ...over,
  };
}

function plan(over: Partial<ExperimentPolicyApplyPlan> = {}): ExperimentPolicyApplyPlan {
  return {
    schema: EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA,
    experiments: [],
    counts: counts(),
    overlays: [],
    overlaysTruncated: false,
    ...over,
  };
}

function files(over: Partial<ExperimentPolicyApplyFileCounts> = {}): ExperimentPolicyApplyFileCounts {
  return {
    applied: 2, alreadyApplied: 1, promptMissing: 1, promptUnsafe: 0, promptTooLarge: 0, writeFailed: 0,
    ...over,
  };
}

function pass(over: Partial<ExperimentPolicyApplyResult> = {}): ExperimentPolicyApplyResult {
  return {
    schema: EXPERIMENT_POLICY_APPLY_SCHEMA,
    applied: true,
    journalState: 'read',
    journalPath: join(dir, 'home', 'improve', 'experiments.jsonl'),
    storeState: 'read',
    storePath: join(dir, 'home', 'improve'),
    storeCorrupt: 0,
    queueState: 'read',
    queuePath: join(dir, 'queue', 'router-queue.md'),
    jobsState: 'read',
    jobsPath: join(dir, 'metrics', 'jobs.jsonl'),
    jobsTruncated: false,
    livePromptExperiments: 1,
    liveExperiments: 2,
    plan: plan(),
    files: files(),
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendExperimentPolicyApplyPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and the four source states', async () => {
    appendExperimentPolicyApplyPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('live=2');
    expect(row!['detail']).toContain('livePrompt=1');
    expect(row!['detail']).toContain('applied=true');
    expect(row!['detail']).toContain('labeled=6');
    expect(row!['detail']).toContain('planned=3');
    expect(row!['detail']).toContain('fApplied=2');
    expect(row!['detail']).toContain('src=journal:read store:read queue:read jobs:read');
  });

  it('journals the no-live-prompt-exposure early return as a clean heartbeat — not-read sources never signal', async () => {
    // The common quiet case: no live prompt-kind experiments, the pass
    // ends before touching the queue or jobs ledger. Designed absence.
    appendExperimentPolicyApplyPass(pass({
      applied: false, livePromptExperiments: 0, liveExperiments: 0, plan: null, files: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=journal:read store:read queue:not-read jobs:not-read');
  });

  it('signals a corrupt experiment journal — unverifiable exposure applies nothing', async () => {
    appendExperimentPolicyApplyPass(pass({
      journalState: 'corrupt', livePromptExperiments: 0, liveExperiments: 0, plan: null, files: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-journal-corrupt']);
  });

  it('signals an adverse policy-document store read — every digest resolves unknown and the pass plans zero overlays', async () => {
    appendExperimentPolicyApplyPass(pass({
      storeState: 'unreadable',
      plan: plan({ counts: counts({ planned: 0, policyUnknown: 6 }) }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-store-unreadable']);
    expect(row!['detail']).toContain('polUnk=6');
  });

  it('never signals a missing store — no policy documents proposed yet is the clean first-run store', async () => {
    appendExperimentPolicyApplyPass(pass({
      storeState: 'missing',
      plan: plan({ counts: counts({ planned: 0, policyUnknown: 6 }) }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('store:missing');
  });

  it('signals corrupt store lines — a torn document resolves its digest default and the arm runs the incumbent prompt', async () => {
    appendExperimentPolicyApplyPass(pass({ storeCorrupt: 2 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-store-corrupt'] });
    expect(row!['detail']).toContain('store:read+2c');
    expect(row!['detail']).toContain('storeCorrupt=2');
  });

  it('signals adverse queue and jobs reads but never missing, not-read or the tolerated jobs-missing absence', async () => {
    appendExperimentPolicyApplyPass(pass({ queueState: 'unreadable', jobsState: 'unreadable' }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-unreadable', 'src-jobs-unreadable']);

    await rm(journalPath);
    appendExperimentPolicyApplyPass(pass({ queueState: 'missing', jobsState: 'missing' }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });

    await rm(journalPath);
    appendExperimentPolicyApplyPass(pass({ queueState: 'error', jobsState: 'not-file' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-queue-error', 'src-jobs-not-file']);
  });

  it('never signals a missing experiment journal — a designed empty install', async () => {
    appendExperimentPolicyApplyPass(pass({
      journalState: 'missing', livePromptExperiments: 0, liveExperiments: 0, plan: null, files: null,
      queueState: 'not-read', jobsState: 'not-read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=journal:missing');
  });

  it('marks a truncated jobs tail in detail without signalling it', async () => {
    appendExperimentPolicyApplyPass(pass({ jobsTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs:read+T');
  });

  it('signals overlays-truncated when the plan hit its per-pass overlay cap', async () => {
    appendExperimentPolicyApplyPass(pass({ plan: plan({ overlaysTruncated: true }) }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['overlays-truncated'] });
    expect(row!['detail']).toContain('overTrunc=true');
  });

  it('signals each prompt-file failure mode but never the designed promptMissing or alreadyApplied tallies', async () => {
    appendExperimentPolicyApplyPass(pass({ files: files({ writeFailed: 1, promptUnsafe: 2, promptTooLarge: 1 }) }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['files-write-failed', 'files-prompt-unsafe', 'files-prompt-too-large']);
    expect(row!['detail']).toContain('fFailed=1');

    // promptMissing self-heals next pass and alreadyApplied is dedup —
    // neither is adverse.
    await rm(journalPath);
    appendExperimentPolicyApplyPass(pass({ files: files({ promptMissing: 4, alreadyApplied: 3, applied: 0 }) }), { journalPath });
    const [quiet] = await rows();
    expect(quiet).toMatchObject({ state: 'ok', signals: [] });
  });

  it('journals a reported pass error as an error row led by pass-error', async () => {
    appendExperimentPolicyApplyPass(pass({ applied: false, plan: null, files: null, error: 'runs-dir-invalid' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('error=runs-dir-invalid');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendExperimentPolicyApplyPass(pass({ error: `store saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendExperimentPolicyApplyPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendExperimentPolicyApplyPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('experimentPolicyApplyPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(experimentPolicyApplyPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', EXPERIMENT_POLICY_APPLY_PASS_JOURNAL_RELATIVE));
  });
});
