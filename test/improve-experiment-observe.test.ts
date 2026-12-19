/**
 * improve.experiment-observe — the read-only per-experiment arm-outcome
 * report (`phm improve experiment observe <id>`). Hermetic: the
 * experiment journal lives under a mkdtemp ASHLR_HOME and the jobs
 * ledger under a mkdtemp runsDir; every side ledger stays missing and
 * reports its own honest state.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdImprove } from '../src/cli/improve.js';

// Every stamped kind now has a landed policy consumer, so the "stamped but no consumer"
// branch is reached by masking a kind here (the real consumer set is untouched).
const maskedConsumerKinds = vi.hoisted(() => new Set<string>());
vi.mock('../src/core/improve/experiments.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/experiments.js')>();
  return {
    ...actual,
    experimentKindHasPolicyConsumer: (kind: Parameters<typeof actual.experimentKindHasPolicyConsumer>[0]) =>
      !maskedConsumerKinds.has(kind) && actual.experimentKindHasPolicyConsumer(kind),
  };
});
import { observeExperiment, experimentMetricColumn, queueStampCoverageFor, EXPERIMENT_OBSERVE_SCHEMA } from '../src/core/improve/experiment-observe.js';
import {
  advanceExperiment,
  experimentJournalPath,
  experimentRecordDigest,
  experimentStates,
  experimentStateDir,
  parseExperimentRecord,
  readExperimentJournal,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';
import {
  POLICY_DOCUMENT_SCHEMA,
  policyDocumentStorePath,
  putPolicyDocument,
} from '../src/core/improve/policy-documents.js';
import { EXPERIMENT_ARMS_MAX_CELLS } from '../src/core/router/experiment-arms.js';

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-observe-1';
const FLOOR = 3;

function record(over: Record<string, unknown> = {}): ExperimentRecord {
  const parsed = parseExperimentRecord({
    schema: 'improve.experiment.v1',
    id: ID,
    ownerScope: 'phantom-fleet',
    dataClass: 'public',
    kind: 'routing',
    state: 'proposed',
    base: { headSha: H('a'), policyDigest: D('1') },
    candidate: { headSha: H('b'), policyDigest: D('2'), author: 'candidate-writer' },
    eval: { datasetDigest: null, verifierDigest: null, reportId: null },
    metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
    allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: FLOOR, canaryPermille: 50, expandedPermille: 900 },
    outcome: { observedDelta: null, reason: null },
    ...over,
  });
  if (!parsed) throw new Error('fixture record failed validation');
  return parsed;
}

const EVAL_BOUND = { datasetDigest: D('3'), verifierDigest: D('4'), reportId: 'passk-1' };
const BIND = { type: 'begin-evaluation' as const, ...EVAL_BOUND };
const RECEIPT = {
  reportId: 'passk-1',
  datasetDigest: D('3'),
  verifierDigest: D('4'),
  headSha: H('b'),
  verifier: 'evaluator-agent',
  verdict: 'improved' as const,
};
const SHADOW_OK = { windowComplete: true, guardrailBreaches: 0, observedDelta: 0.02 };

/** Journal the fixture experiment to 'canary' — live exposure, candidatePermille 50. */
function journalCanary(over: Record<string, unknown> = {}): void {
  const base = record(over);
  expect(registerExperiment(experimentJournalPath(), base).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), base.id, BIND).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), base.id, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), base.id, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
}

const TS = '2026-01-01T00:00:00Z';

/** A finished+merged jobs row stamped into an arm; every productivity field recorded. */
function doneRow(job: string, arm: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: 'finish', job, lane: 'codex', ab: ID, arm,
    exit_code: 0, wall_s: 100, cost_usd: 0.25, ci_first_pass: true,
    outcome: 'MERGED', ts: TS, ...over,
  });
}

let root: string;
let runsDir: string;
let logs: string[];
let errors: string[];

function writeJobs(rows: string[]): void {
  const dir = join(runsDir, 'metrics');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'jobs.jsonl'), `${rows.join('\n')}\n`);
}

function lastJson(): any {
  const line = logs.at(-1);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

beforeEach(() => {
  maskedConsumerKinds.clear();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'phm-exp-observe-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('ASHLR_HOME', join(root, '.ashlr'));
  mkdirSync(join(root, '.ashlr'), { recursive: true, mode: 0o700 });
  runsDir = join(root, 'runs');
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('phm improve experiment observe usage', () => {
  it('refuses a missing id, unknown options and a valueless --runs-dir', async () => {
    expect(await cmdImprove(['experiment', 'observe'])).toBe(2);
    expect(await cmdImprove(['experiment', 'observe', ID, '--bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir'])).toBe(2);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', '  '])).toBe(2);
    expect(errors.some((e) => e.includes('phm improve experiment observe'))).toBe(true);
  });
});

describe('observeExperiment journal handling', () => {
  it('refuses an unknown experiment and a corrupt journal', async () => {
    const missing = await observeExperiment({ id: ID, runsDir });
    expect(missing.state).toBe('refused');
    if (missing.state === 'refused') expect(missing.reason).toBe('unknown-experiment');

    journalCanary();
    const journalPath = experimentJournalPath();
    writeFileSync(journalPath, 'this is not a journal row\n');
    const corrupt = await observeExperiment({ id: ID, runsDir });
    expect(corrupt.state).toBe('refused');
    if (corrupt.state === 'refused') expect(corrupt.reason).toBe('journal-corrupt');
  });

  it('reports arms:null with the ledger state when jobs.jsonl is absent', async () => {
    journalCanary();
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.schema).toBe(EXPERIMENT_OBSERVE_SCHEMA);
    expect(res.report.evidence.jobs_state).toBe('missing');
    expect(res.report.evidence.labeled_outcomes).toBe(0);
    expect(res.report.arms).toBeNull();
    expect(res.report.experiment.id).toBe(ID);
    expect(res.report.experiment.state).toBe('canary');
    expect(res.report.experiment.candidatePermille).toBe(50);
    expect(res.report.experiment.jobSurface).toBe(true);
    // 'routing' is a per-job kind (stamped) and experiment-policy-apply
    // applies its lane hint, so its arm deltas are a policy effect.
    expect(res.report.experiment.hasPolicyConsumer).toBe(true);
    const journaled = experimentStates(readExperimentJournal(experimentJournalPath())).get(ID);
    expect(journaled).toBeDefined();
    expect(res.report.experiment.digest).toBe(experimentRecordDigest(journaled!));
    expect(res.report.experiment.journalRows).toBe(4);
    expect(res.report.experiment.lastTransitionAt).not.toBeNull();
  });
});

describe('phm improve experiment observe <id>', () => {
  it('folds stamped jobs.jsonl rows into per-arm completion and tallies', async () => {
    journalCanary();
    writeJobs([
      // candidate arm: four finished, merged, CI-passed jobs — over the floor of 3.
      doneRow('RQ-C1', 'candidate'),
      doneRow('RQ-C2', 'candidate', { cost_usd: 0.5, wall_s: 200 }),
      doneRow('RQ-C3', 'candidate', { ci_first_pass: false }),
      doneRow('RQ-C4', 'candidate', { outcome: 'CLOSED' }),
      // control arm: two completed, one still claimed with no verdict.
      doneRow('RQ-T1', 'control'),
      doneRow('RQ-T2', 'control'),
      JSON.stringify({ event: 'claim', job: 'RQ-T3', lane: 'codex', ab: ID, arm: 'control', ts: TS }),
      // a batch member's task_outcome word is a terminal verdict too.
      JSON.stringify({ event: 'task_outcome', job: 'RQ-T4', lane: 'codex', ab: ID, arm: 'control', outcome: 'done', batch: 'RQ-BATCH-9', ts: TS }),
      // unexpected arm labels under this ab surface in `other`, never folded into an arm.
      doneRow('RQ-X1', 'placebo'),
      // a lane-less stamped row still joins its arm — the ab= tag proves
      // the ab=/arm= pair, so arm is the experiment label, not a lane.
      JSON.stringify({ event: 'finish', job: 'RQ-NOLANE', ab: ID, arm: 'candidate', exit_code: 0, outcome: 'MERGED', ts: TS }),
      // an ab= tag with no arm= on any of the job's rows tallies under arm=null.
      JSON.stringify({ event: 'finish', job: 'RQ-NOARM', lane: 'codex', ab: ID, exit_code: 0, outcome: 'MERGED', ts: TS }),
      // other experiments' and unlabeled work never join this report's cohort.
      doneRow('RQ-OTHER', 'candidate', { ab: 'exp-other-9' }),
      JSON.stringify({ event: 'finish', job: 'RQ-NONE', lane: 'codex', outcome: 'MERGED', ts: TS }),
    ]);

    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir, '--json'])).toBe(0);
    const r = lastJson();
    expect(r.schema).toBe(EXPERIMENT_OBSERVE_SCHEMA);
    expect(r.experiment.id).toBe(ID);
    expect(r.experiment.state).toBe('canary');
    expect(r.evidence.jobs_state).toBe('read');
    expect(r.evidence.jobs_truncated).toBe(false);
    // 5 candidate (C1-C4 + lane-less NOLANE) + 4 control (T1-T4) + placebo + noarm = 11 labeled outcomes.
    expect(r.evidence.labeled_outcomes).toBe(11);

    const c = r.arms.candidate;
    expect(c.jobs).toBe(5);
    // RQ-C4 closed unmerged and RQ-NOLANE's lane-less stamp still completed —
    // a terminal verdict is a completed assignment.
    expect(c.completed).toBe(5);
    expect(c.unfinished).toBe(0);
    expect(c.finish_verdicts).toBe(5);
    expect(c.meets_min_completed).toBe(true);
    expect(c.resolved).toBe(5);
    expect(c.held).toBe(4);
    expect(c.reverted).toBe(0);
    expect(c.merge_rate).toBe(0.8);
    expect(c.ci_first_pass_known).toBe(4);
    expect(c.ci_first_pass_rate).toBe(0.75);
    expect(c.cost_known).toBe(4);
    expect(c.cost_usd_mean).toBeCloseTo(0.3125, 6);
    expect(c.wall_known).toBe(4);
    expect(c.wall_s_mean).toBeCloseTo(125, 6);

    const t = r.arms.control;
    expect(t.jobs).toBe(4);
    // T3 has no verdict; T4 completed on its task_outcome word alone.
    expect(t.completed).toBe(3);
    expect(t.unfinished).toBe(1);
    expect(t.task_outcomes).toBe(1);
    expect(t.meets_min_completed).toBe(true);
    expect(t.resolved).toBe(2);
    expect(t.held).toBe(2);
    expect(t.merge_rate).toBe(1);

    expect(r.arms.other).toHaveLength(2);
    const placebo = r.arms.other.find((x: any) => x.arm === 'placebo');
    const noArm = r.arms.other.find((x: any) => x.arm === null);
    expect(placebo.jobs).toBe(1);
    expect(noArm.jobs).toBe(1);
    expect(noArm.ab).toBe(ID);

    // arms.deltas: candidate-minus-control per measured column, each with
    // the column's own per-arm denominator — the arithmetic an expand
    // event's observedDelta needs once the caller picks the column.
    const deltas = Object.fromEntries(r.arms.deltas.map((d: any) => [d.column, d]));
    expect(Object.keys(deltas).sort()).toEqual([
      'ci_first_pass_rate', 'cost_usd_mean', 'launch_attempt_mean', 'launch_fail_rate',
      'launch_give_up_rate', 'launch_retry_rate', 'merge_rate', 'revert_rate', 'wall_s_mean',
    ]);
    expect(deltas['merge_rate']).toMatchObject({ candidate: 0.8, control: 1, delta: -0.2, candidate_n: 5, control_n: 2 });
    expect(deltas['ci_first_pass_rate']).toMatchObject({ candidate: 0.75, control: 1, delta: -0.25, candidate_n: 4, control_n: 2 });
    expect(deltas['cost_usd_mean']).toMatchObject({ candidate: 0.3125, control: 0.25, delta: 0.0625, candidate_n: 4, control_n: 2 });
    expect(deltas['wall_s_mean']).toMatchObject({ candidate: 125, control: 100, delta: 25, candidate_n: 4, control_n: 2 });
    for (const column of ['launch_fail_rate', 'launch_retry_rate', 'launch_give_up_rate']) {
      expect(deltas[column]).toMatchObject({ candidate: 0, control: 0, delta: 0, candidate_n: 5, control_n: 4 });
    }
    expect(deltas['launch_attempt_mean']).toMatchObject({ candidate: null, control: null, delta: null, candidate_n: 0, control_n: 0 });
    expect(deltas['revert_rate']).toMatchObject({ candidate: 0, control: 0, delta: 0, candidate_n: 5, control_n: 2 });
  });

  it('keeps arm deltas null when either arm recorded no value for the column', async () => {
    journalCanary();
    // A claim supplies the jobs denominator for receipt incidence.
    // Merge, CI, cost, wall time and attempts need additional evidence.
    writeJobs([
      doneRow('RQ-C1', 'candidate'),
      doneRow('RQ-C2', 'candidate'),
      doneRow('RQ-C3', 'candidate'),
      JSON.stringify({ event: 'claim', job: 'RQ-T1', lane: 'codex', ab: ID, arm: 'control', ts: TS }),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const arms = res.report.arms!;
    expect(arms.control.jobs).toBe(1);
    expect(arms.control.completed).toBe(0);
    for (const d of arms.deltas) {
      if (d.column.startsWith('launch_') && d.column.endsWith('_rate')) {
        expect(d).toMatchObject({ candidate: 0, control: 0, delta: 0, candidate_n: 3, control_n: 1 });
      } else {
        expect(d).toMatchObject({ control: null, delta: null, control_n: 0 });
        if (d.column === 'launch_attempt_mean') expect(d).toMatchObject({ candidate: null, candidate_n: 0 });
        else expect(d.candidate).not.toBeNull();
      }
    }
    // merge_rate's denominator is resolved, not a *_known count.
    const merge = arms.deltas.find((d) => d.column === 'merge_rate')!;
    expect(merge.candidate_n).toBe(3);
    expect(merge.control_n).toBe(0);
  });

  it('compares the arms using the latest launch-failure receipt per job', async () => {
    journalCanary({ metric: { name: 'launch-retry-rate', direction: 'decrease', predictedDelta: -0.1 } });
    const failure = { event: 'launch_failed', lane: 'codex', ab: ID, ts: TS };
    writeJobs([
      JSON.stringify({ ...failure, job: 'RQ-C3', arm: 'candidate', reason: 'launch_timeout', class: 'retryable', action: 'retry', attempt: 1, ts: '2025-12-31T23:59:00Z' }),
      JSON.stringify({ ...failure, job: 'RQ-C3', arm: 'candidate', reason: 'launch_timeout', class: 'retryable', action: 'retry', attempt: 2 }),
      doneRow('RQ-C1', 'candidate'),
      doneRow('RQ-C2', 'candidate', { reverted: true }),
      doneRow('RQ-C3', 'candidate'),
      doneRow('RQ-T1', 'control'),
      JSON.stringify({ ...failure, job: 'RQ-T2', arm: 'control', reason: 'precheck_park', class: 'permanent', action: 'give_up', attempt: 1 }),
      doneRow('RQ-T2', 'control'),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.experiment.metric_column).toBe('launch_retry_rate');
    const arms = res.report.arms!;
    expect(arms.candidate).toMatchObject({
      jobs: 3, launch_fail_known: 1, launch_retried: 1, launch_gave_up: 0,
      launch_retryable: 1, launch_permanent: 0, launch_attempt_known: 1, launch_attempt_mean: 2,
      launch_fail_rate: 0.333333, launch_retry_rate: 0.333333, launch_give_up_rate: 0,
    });
    expect(arms.control).toMatchObject({
      jobs: 2, launch_fail_known: 1, launch_retried: 0, launch_gave_up: 1,
      launch_retryable: 0, launch_permanent: 1, launch_attempt_known: 1, launch_attempt_mean: 1,
      launch_fail_rate: 0.5, launch_retry_rate: 0, launch_give_up_rate: 0.5,
    });
    const deltas = Object.fromEntries(arms.deltas.map((delta) => [delta.column, delta]));
    expect(deltas.launch_fail_rate).toMatchObject({ candidate: 0.333333, control: 0.5, delta: -0.166667, candidate_n: 3, control_n: 2 });
    expect(deltas.launch_retry_rate).toMatchObject({ candidate: 0.333333, control: 0, delta: 0.333333, candidate_n: 3, control_n: 2 });
    expect(deltas.launch_give_up_rate).toMatchObject({ candidate: 0, control: 0.5, delta: -0.5, candidate_n: 3, control_n: 2 });
    expect(deltas.launch_attempt_mean).toMatchObject({ candidate: 2, control: 1, delta: 1, candidate_n: 1, control_n: 1 });
    expect(deltas.revert_rate).toMatchObject({ candidate: 0.333333, control: 0, delta: 0.333333, candidate_n: 3, control_n: 2 });
    expect(arms.metric_delta).toEqual(deltas.launch_retry_rate);
  });

  it('keeps receipt incidence unknown for an arm without any jobs', async () => {
    journalCanary({ metric: { name: 'launch-retry-rate', direction: 'decrease', predictedDelta: -0.1 } });
    writeJobs([doneRow('RQ-C1', 'candidate')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.arms?.control).toMatchObject({ jobs: 0, launch_fail_known: 0, launch_fail_rate: null });
    expect(res.report.arms?.metric_delta).toMatchObject({ candidate: 0, control: null, delta: null, candidate_n: 1, control_n: 0 });
  });

  it('keeps declared arm evidence when unexpected labels reach the display cap', async () => {
    journalCanary();
    writeJobs([
      ...Array.from({ length: EXPERIMENT_ARMS_MAX_CELLS }, (_, index) => doneRow(`RQ-X${index}`, `alt-${index}`)),
      doneRow('RQ-C1', 'candidate'),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.arms?.other).toHaveLength(EXPERIMENT_ARMS_MAX_CELLS);
    expect(res.report.arms?.candidate).toMatchObject({ jobs: 1, resolved: 1, merge_rate: 1, launch_fail_rate: 0 });
  });

  it('reports joined review evidence by arm in JSON and text', async () => {
    journalCanary();
    const repo = 'ashlrai/phantom';
    const prUrl = (pr: number) => `https://github.com/${repo}/pull/${pr}`;
    const reviewAt = '2026-01-01T00:00:00Z';
    const mergedAt = '2026-01-01T01:00:00Z';
    const headSha = H('a');
    writeJobs([
      doneRow('RQ-C1', 'candidate', { pr_url: prUrl(42), ts: mergedAt, mergedAt }),
      doneRow('RQ-T1', 'control', { pr_url: prUrl(43), ts: mergedAt, mergedAt }),
      doneRow('RQ-C2', 'candidate', { pr_url: prUrl(44), ts: mergedAt, mergedAt }),
    ]);
    const fleet = join(root, '.ashlr', 'fleet');
    const devin = join(root, '.ashlr', 'devin');
    mkdirSync(fleet, { recursive: true });
    mkdirSync(devin, { recursive: true });
    const crossReview = (pr: number, outcome: string, reason: string) => JSON.stringify({
      schemaVersion: 1, kind: 'review', at: reviewAt, repo, pr, prUrl: prUrl(pr),
      reviewedHeadSha: headSha, diffSha256: D('b'), producerPool: 'mac-a', producerFamily: 'openai',
      reviewerPool: 'mac-b', reviewerFamily: 'claude', outcome, reasons: [reason], failure: null, skippedFor: [],
    });
    const reviewLoad = (number: number, state: string, findingsCount: number | null, findingsSampled: number) => JSON.stringify({
      v: 1, at: reviewAt, repo, number, headSha, key: `${repo}#${number}@${headSha}`,
      state, findingsCount, findingsSampled, engine: 'devin', model: null, family: null, seatId: null,
    });
    writeFileSync(join(fleet, 'cross-review.jsonl'), [
      crossReview(42, 'approve', 'correct-and-scoped'), crossReview(43, 'reject', 'missing-tests'),
    ].join('\n'));
    writeFileSync(join(devin, 'review-signals.jsonl'), [
      reviewLoad(42, 'triggered', 4, 2), reviewLoad(43, 'refused', null, 0),
    ].join('\n'));

    const args = ['experiment', 'observe', ID, '--runs-dir', runsDir];
    expect(await cmdImprove([...args, '--json'])).toBe(0);
    expect(lastJson().arms).toMatchObject({
      candidate: {
        jobs: 2, completed: 2, cross_review_known: 1, review_load_known: 1,
        cross_review: { approve: 1, reject: 0, failed: 0, skipped: 0 },
        review_load: { triggered: 1, refused: 0, findings_mean: 4 },
      },
      control: {
        jobs: 1, completed: 1, cross_review_known: 1, review_load_known: 1,
        cross_review: { approve: 0, reject: 1, failed: 0, skipped: 0 },
        review_load: { triggered: 0, refused: 1, findings_mean: null },
      },
    });
    expect(await cmdImprove(args)).toBe(0);
    expect(logs.find((line) => line.startsWith('  candidate:'))).toContain('review_load=1(triggered:1,refused:0,findings_mean:4)');
    expect(logs.find((line) => line.startsWith('  control:'))).toContain('cross_review=1(approve:0,reject:1,failed:0,skipped:0)');
  });

  it('reports jobSurface:false for a kind with no per-job dispatch surface', async () => {
    // A 'skill' experiment in live exposure authorizes candidatePermille but
    // the stamp writer never allocates its labels — the report must say so
    // rather than let a zero labeled cohort read as starvation.
    journalCanary({ kind: 'skill' });
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.experiment.kind).toBe('skill');
    expect(res.report.experiment.jobSurface).toBe(false);
    expect(res.report.experiment.hasPolicyConsumer).toBe(false);
    expect(res.report.experiment.candidatePermille).toBe(50);
  });

  it('reports hasPolicyConsumer per kind — stamped kinds split on a landed consumer', async () => {
    // 'prompt' and 'routing' both reach experiment-policy-apply (a landed
    // consumer). The report must tell a stamped kind with a consumer apart
    // from one without (masked here), so such a delta never reads as a policy
    // effect.
    journalCanary({ kind: 'prompt', id: 'exp-prompt-1' });
    const prompt = await observeExperiment({ id: 'exp-prompt-1', runsDir });
    expect(prompt.state).toBe('read');
    if (prompt.state === 'read') {
      expect(prompt.report.experiment.jobSurface).toBe(true);
      expect(prompt.report.experiment.hasPolicyConsumer).toBe(true);
    }
    journalCanary({ kind: 'routing', id: 'exp-routing-1' });
    const routing = await observeExperiment({ id: 'exp-routing-1', runsDir });
    expect(routing.state).toBe('read');
    if (routing.state === 'read') {
      expect(routing.report.experiment.jobSurface).toBe(true);
      expect(routing.report.experiment.hasPolicyConsumer).toBe(true);
    }
    maskedConsumerKinds.add('routing');
    const masked = await observeExperiment({ id: 'exp-routing-1', runsDir });
    expect(masked.state).toBe('read');
    if (masked.state === 'read') {
      expect(masked.report.experiment.jobSurface).toBe(true);
      expect(masked.report.experiment.hasPolicyConsumer).toBe(false);
    }
  });

  it('meets_min_completed stays false while an arm is under the record floor', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.arms!.candidate.completed).toBe(1);
    expect(res.report.arms!.candidate.meets_min_completed).toBe(false);
    expect(res.report.arms!.control.completed).toBe(1);
    expect(res.report.arms!.control.meets_min_completed).toBe(false);
  });

  it('prints a human-readable arm summary', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain(`${ID} canary`);
    expect(out).toContain('candidate: jobs=1 completed=1');
    expect(out).toContain('control: jobs=1 completed=1');
    expect(out).toContain('meets_floor=false');
    expect(out).toContain('delta merge_rate: candidate=1 control=1 diff=0 (n=1/1)');
    expect(out).toContain('delta wall_s_mean: candidate=100 control=100 diff=0 (n=1/1)');
  });

  it('prints the no-per-job-surface note for a kind the stamp writer never allocates', async () => {
    journalCanary({ kind: 'loop' });
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain(`${ID} canary loop`);
    expect(out).toContain("kind 'loop' has no per-job dispatch surface");
  });

  it('warns that a stamped kind with no policy consumer measures task-mix noise', async () => {
    // A stamped, measured kind (jobSurface) whose consumer is masked: nothing
    // applies its arm policy, so the arm deltas cannot be a policy effect.
    maskedConsumerKinds.add('routing');
    journalCanary({ kind: 'routing' });
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain("kind 'routing' is stamped and measured but no consumer applies its arm policy");
    expect(out).toContain('task-mix noise');
  });

  it('reports queue_stamps coverage for stamped queue lines', async () => {
    journalCanary();
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'router-queue.md'), [
      // stamped and still queued — pre-dispatch only.
      '- READY RQ-PEND (P1, repo=phantom, ab=exp-observe-1 arm=candidate): pending stamped work',
      // a different experiment's stamp never joins this report.
      '- READY RQ-OTHER (P1, repo=phantom, ab=exp-other-9 arm=candidate): unrelated',
      // unlabeled queue work never joins either.
      '- READY RQ-PLAIN (P1, repo=phantom): plain work',
      'not a router line at all',
    ].join('\n'));
    writeJobs([
      JSON.stringify({ event: 'enqueue', job: 'RQ-PEND', lane: 'codex', ab: ID, arm: 'candidate', ts: TS }),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const q = res.report.evidence.queue_stamps;
    expect(q.queue_state).toBe('read');
    expect(q.stamped_lines).toBe(1);
    expect(q.stamped_jobs).toBe(1);
    // enqueue is pre-dispatch — the stamped job has not executed, so no
    // dispatched/labeled coverage is claimed.
    expect(q.dispatched_jobs).toBe(0);
    expect(q.labeled_jobs).toBe(0);
    expect(q.unlabeled_dispatched).toBe(0);
  });

  it('counts unlabeled_dispatched when a stamped job executes without the label reaching rows', async () => {
    journalCanary();
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'router-queue.md'), [
      '- CLAIMED RQ-GOOD (P1, repo=phantom, ab=exp-observe-1 arm=candidate): stamped good',
      '- READY RQ-PEND (P1, repo=phantom, ab=exp-observe-1 arm=control): stamped pending',
      '- CLAIMED RQ-BAD (P1, repo=phantom, ab=exp-observe-1 arm=candidate): stamped bad',
    ].join('\n'));
    writeJobs([
      // RQ-GOOD dispatched with labels on every row.
      JSON.stringify({ event: 'claim', job: 'RQ-GOOD', lane: 'codex', ab: ID, arm: 'candidate', ts: TS }),
      JSON.stringify({ event: 'finish', job: 'RQ-GOOD', lane: 'codex', ab: ID, arm: 'candidate', exit_code: 0, outcome: 'MERGED', ts: TS }),
      // RQ-BAD dispatched with NO labeled row — labels never reached the ledger.
      JSON.stringify({ event: 'claim', job: 'RQ-BAD', lane: 'codex', ts: TS }),
      JSON.stringify({ event: 'finish', job: 'RQ-BAD', lane: 'codex', exit_code: 0, outcome: 'MERGED', ts: TS }),
      // RQ-PEND only pre-dispatch rows — not counted as dispatched.
      JSON.stringify({ event: 'enqueue', job: 'RQ-PEND', lane: 'codex', ab: ID, arm: 'control', ts: TS }),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const q = res.report.evidence.queue_stamps;
    expect(q.queue_state).toBe('read');
    expect(q.stamped_lines).toBe(3);
    expect(q.stamped_jobs).toBe(3);
    expect(q.dispatched_jobs).toBe(2);
    expect(q.labeled_jobs).toBe(1);
    expect(q.unlabeled_dispatched).toBe(1);
  });

  it('reports queue_stamps unknowns when the queue or jobs tail does not read', async () => {
    journalCanary();
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const q = res.report.evidence.queue_stamps;
    // No queue file exists under this runsDir — a designed absence, and
    // every stamped count stays null rather than zeroed.
    expect(q.queue_state).toBe('missing');
    expect(q.stamped_lines).toBeNull();
    expect(q.dispatched_jobs).toBeNull();
  });

  it('queueStampCoverageFor folds every requested id over the same two reads', async () => {
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'router-queue.md'), [
      // ID: one labeled dispatch, one unlabeled dispatch, one still queued.
      '- CLAIMED job-a (P1, repo=phantom, ab=exp-observe-1 arm=candidate): labeled',
      '- CLAIMED job-b (P1, repo=phantom, ab=exp-observe-1 arm=control): lost',
      '- READY job-e (P1, repo=phantom, ab=exp-observe-1 arm=candidate): pending',
      // A second experiment: both stamped jobs dispatched and labeled.
      '- CLAIMED job-c (P1, repo=phantom, ab=exp-other-2 arm=candidate): other',
      '- CLAIMED job-d (P1, repo=phantom, ab=exp-other-2 arm=control): other',
      // Unstamped work never joins any id's coverage.
      '- READY job-f (P1, repo=phantom): plain',
    ].join('\n'));
    writeJobs([
      JSON.stringify({ event: 'claim', job: 'job-a', lane: 'codex', ab: ID, arm: 'candidate', ts: TS }),
      JSON.stringify({ event: 'finish', job: 'job-a', lane: 'codex', ab: ID, arm: 'candidate', exit_code: 0, ts: TS }),
      // job-b executed with no row carrying ab= — the plumbing gap.
      JSON.stringify({ event: 'claim', job: 'job-b', lane: 'codex', ts: TS }),
      JSON.stringify({ event: 'finish', job: 'job-b', lane: 'codex', exit_code: 0, ts: TS }),
      // job-e has only a pre-dispatch row — not counted as dispatched.
      JSON.stringify({ event: 'enqueue', job: 'job-e', lane: 'codex', ab: ID, arm: 'candidate', ts: TS }),
      JSON.stringify({ event: 'claim', job: 'job-c', lane: 'codex', ab: 'exp-other-2', arm: 'candidate', ts: TS }),
      JSON.stringify({ event: 'claim', job: 'job-d', lane: 'codex', ab: 'exp-other-2', arm: 'control', ts: TS }),
    ]);
    const coverage = await queueStampCoverageFor({
      experimentIds: new Set([ID, 'exp-other-2', 'exp-none-3']),
      runsDir,
    });
    const mine = coverage.get(ID)!;
    expect(mine.queue_state).toBe('read');
    expect(mine.stamped_lines).toBe(3);
    expect(mine.stamped_jobs).toBe(3);
    expect(mine.dispatched_jobs).toBe(2);
    expect(mine.labeled_jobs).toBe(1);
    expect(mine.unlabeled_dispatched).toBe(1);
    const other = coverage.get('exp-other-2')!;
    expect(other.stamped_jobs).toBe(2);
    expect(other.dispatched_jobs).toBe(2);
    expect(other.labeled_jobs).toBe(2);
    expect(other.unlabeled_dispatched).toBe(0);
    // An id with no stamped lines reports the same zeros the single-id
    // read returns — never nulls.
    const none = coverage.get('exp-none-3')!;
    expect(none.queue_state).toBe('read');
    expect(none.stamped_lines).toBe(0);
    expect(none.stamped_jobs).toBe(0);
    expect(none.dispatched_jobs).toBe(0);
    expect(none.unlabeled_dispatched).toBe(0);
  });

  it('queueStampCoverageFor reports degraded states identically for every id', async () => {
    // No queue file under this runsDir — every requested id reads the
    // same 'missing' state with null counts.
    const coverage = await queueStampCoverageFor({
      experimentIds: new Set([ID, 'exp-other-2']),
      runsDir,
    });
    for (const id of [ID, 'exp-other-2']) {
      const c = coverage.get(id)!;
      expect(c.queue_state).toBe('missing');
      expect(c.stamped_lines).toBeNull();
      expect(c.unlabeled_dispatched).toBeNull();
    }
    // An empty id set reads nothing and returns an empty map.
    const empty = await queueStampCoverageFor({ experimentIds: new Set(), runsDir });
    expect(empty.size).toBe(0);
  });

  it('prints the side-ledger sources, fold diagnostics and queue stamp coverage', async () => {
    journalCanary();
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, 'router-queue.md'), [
      '- CLAIMED RQ-GOOD (P1, repo=phantom, ab=exp-observe-1 arm=candidate): stamped good',
      '- READY RQ-PEND (P1, repo=phantom, ab=exp-observe-1 arm=control): stamped pending',
    ].join('\n'));
    writeJobs([
      'this line is not json',
      JSON.stringify({ event: 'claim', job: 'RQ-GOOD', lane: 'codex', ab: ID, arm: 'candidate', ts: TS }),
      JSON.stringify({ event: 'finish', job: 'RQ-GOOD', lane: 'codex', ab: ID, arm: 'candidate', exit_code: 0, outcome: 'MERGED', ts: TS }),
      JSON.stringify({ event: 'enqueue', job: 'RQ-PEND', lane: 'codex', ab: ID, arm: 'control', ts: TS }),
    ]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    // Every side ledger is absent on this install — the sources line names
    // each join's own state rather than implying coverage.
    expect(out).toContain('sources merge_events=missing revert_ledger=');
    expect(out).toContain('spend=missing reward=');
    // The malformed jobs line is reported, never silently dropped.
    expect(out).toContain('fold malformed=1');
    // Queue-side coverage renders with unknowns where the jobs tail cannot
    // yet prove dispatch — RQ-PEND has only pre-dispatch rows.
    expect(out).toContain('queue stamps lines=2 jobs=2 dispatched=1 labeled=1 unlabeled_dispatched=0');
  });

  it('prints queue stamps unavailable when the queue read degraded', async () => {
    journalCanary();
    const queueDir = join(runsDir, 'queue');
    mkdirSync(queueDir, { recursive: true });
    // A directory at the queue path reads 'not-file' — degraded, not absent.
    mkdirSync(join(queueDir, 'router-queue.md'));
    writeJobs([doneRow('RQ-C1', 'candidate')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain('queue stamps unavailable — router-queue.md not-file');
    expect(out).toContain('sources merge_events=missing');
  });

  it('fails the command when a side ledger the tallies join through degraded', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    // merge-events.jsonl feeds resolved/held/reverted — a directory at the
    // path reports 'not-file', so merge coverage is degraded evidence.
    mkdirSync(join(runsDir, 'metrics', 'merge-events.jsonl'));
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(1);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir, '--json'])).toBe(1);
    const out = logs.join('\n');
    expect(out).toContain('merge_events=not-file');
  });

  it('keeps the command clean when side ledgers are designed-absent', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    // No side ledger exists on this install — 'missing' is the honest empty
    // state, not degradation, so the verdict stays 0.
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('sources merge_events=missing');
    expect(out).toContain('queue stamps unavailable — router-queue.md missing');
  });
});

describe('experimentMetricColumn', () => {
  it('resolves spellings that literally name a measured column', () => {
    expect(experimentMetricColumn('merge-rate')).toBe('merge_rate');
    expect(experimentMetricColumn('merge_rate')).toBe('merge_rate');
    expect(experimentMetricColumn('Merge Rate')).toBe('merge_rate');
    expect(experimentMetricColumn('held-merge-rate')).toBe('merge_rate');
    expect(experimentMetricColumn('ci-first-pass-rate')).toBe('ci_first_pass_rate');
    expect(experimentMetricColumn('ci_first_pass')).toBe('ci_first_pass_rate');
    expect(experimentMetricColumn('ci pass rate')).toBe('ci_first_pass_rate');
    expect(experimentMetricColumn('cost-usd-mean')).toBe('cost_usd_mean');
    expect(experimentMetricColumn('mean cost usd')).toBe('cost_usd_mean');
    expect(experimentMetricColumn('wall_s_mean')).toBe('wall_s_mean');
    expect(experimentMetricColumn('wall-time-mean')).toBe('wall_s_mean');
    expect(experimentMetricColumn('mean wall time')).toBe('wall_s_mean');
    expect(experimentMetricColumn('launch-fail-rate')).toBe('launch_fail_rate');
    expect(experimentMetricColumn('launch failure rate')).toBe('launch_fail_rate');
    expect(experimentMetricColumn('launch-give-up-rate')).toBe('launch_give_up_rate');
    expect(experimentMetricColumn('launch-retry-rate')).toBe('launch_retry_rate');
    expect(experimentMetricColumn('launch attempt mean')).toBe('launch_attempt_mean');
    expect(experimentMetricColumn('revert-rate')).toBe('revert_rate');
    expect(experimentMetricColumn('merge-revert-rate')).toBe('revert_rate');
  });

  it('leaves names outside the registry unresolved — never a borrowed column', () => {
    // The strategy doc's own example metric names evidence the jobs
    // ledger does not carry.
    expect(experimentMetricColumn('durable-completions-per-assignment')).toBeNull();
    // Names that resemble a column but name a different statistic stay
    // unresolved rather than borrowing an unrelated delta.
    expect(experimentMetricColumn('cost-per-merge')).toBeNull();
    expect(experimentMetricColumn('tokens-per-merge')).toBeNull();
    expect(experimentMetricColumn('time-to-merge')).toBeNull();
    expect(experimentMetricColumn('merge-rate-delta')).toBeNull();
    expect(experimentMetricColumn('')).toBeNull();
    expect(experimentMetricColumn('   ')).toBeNull();
  });
});

describe('observeExperiment metric column resolution', () => {
  it('reports metric_column and metric_delta for a recognized metric name', async () => {
    journalCanary(); // fixture metric.name is 'merge-rate' -> merge_rate
    writeJobs([
      doneRow('RQ-C1', 'candidate'),
      doneRow('RQ-C2', 'candidate', { cost_usd: 0.5, wall_s: 200 }),
      doneRow('RQ-T1', 'control'),
      doneRow('RQ-T2', 'control'),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.experiment.metric_column).toBe('merge_rate');
    const arms = res.report.arms!;
    expect(arms.metric_delta).not.toBeNull();
    expect(arms.metric_delta!.column).toBe('merge_rate');
    // The resolved row is the same object arms.deltas carries — the
    // observedDelta candidate with its own denominators.
    const mergeDelta = arms.deltas.find((d) => d.column === 'merge_rate')!;
    expect(arms.metric_delta).toEqual(mergeDelta);
    expect(arms.metric_delta!.delta).toBe(mergeDelta.delta);
  });

  it('resolves metric_column even when the jobs ledger did not read', async () => {
    journalCanary();
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.evidence.jobs_state).toBe('missing');
    expect(res.report.arms).toBeNull();
    // The column resolution is a property of the record's declared
    // metric — it reports even with no arm evidence to delta over.
    expect(res.report.experiment.metric_column).toBe('merge_rate');
  });

  it('reports metric_column null and metric_delta null for an unrecognized name', async () => {
    journalCanary({ metric: { name: 'durable-completions-per-assignment', direction: 'increase', predictedDelta: 0.03 } });
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.experiment.metric.name).toBe('durable-completions-per-assignment');
    expect(res.report.experiment.metric_column).toBeNull();
    expect(res.report.arms!.metric_delta).toBeNull();
    // The per-column deltas still report — the caller's semantic choice
    // is unchanged for names the registry does not recognize.
    expect(res.report.arms!.deltas).toHaveLength(9);
  });

  it('prints the resolved column and the observedDelta candidate', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('column=merge_rate');
    expect(out).toContain('observedDelta candidate (merge_rate): 0 (n=1/1)');
  });

  it('prints column=unresolved and no observedDelta line for an unrecognized name', async () => {
    journalCanary({ metric: { name: 'durable-completions-per-assignment', direction: 'increase', predictedDelta: 0.03 } });
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('column=unresolved');
    expect(out).not.toContain('observedDelta candidate');
  });
});

describe('observeExperiment policy document resolution', () => {
  function policyDoc(kind: string, surface: string, revision: string, content: unknown): Record<string, unknown> {
    return { schema: POLICY_DOCUMENT_SCHEMA, kind, surface, revision, content };
  }

  it('reports store missing and both arms unknown when no document was ever published', async () => {
    journalCanary();
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const pd = res.report.policy_documents;
    expect(pd.store_state).toBe('missing');
    expect(pd.corrupt).toBe(0);
    expect(pd.base.state).toBe('unknown');
    expect(pd.candidate.state).toBe('unknown');
    expect(pd.base.policyDigest).toBe(D('1'));
    expect(pd.candidate.policyDigest).toBe(D('2'));
    // An unread store leaves the pair assessment unknown, never guessed.
    expect(pd.assessment.policy_effect_basis).toBeNull();
  });

  it('resolves stored arm documents with their kind, surface and revision', async () => {
    const basePut = putPolicyDocument(policyDoc('routing', 'router.weights.v1', 'rev-base', { weights: { work: 0.5 } }));
    const candPut = putPolicyDocument(policyDoc('routing', 'router.weights.v1', 'rev-cand', { weights: { work: 0.7 } }));
    expect(basePut.ok && candPut.ok).toBe(true);
    if (!basePut.ok || !candPut.ok) return;
    journalCanary({
      base: { headSha: H('a'), policyDigest: basePut.digest },
      candidate: { headSha: H('b'), policyDigest: candPut.digest, author: 'candidate-writer' },
    });
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const pd = res.report.policy_documents;
    expect(pd.store_state).toBe('read');
    expect(pd.corrupt).toBe(0);
    expect(pd.base).toEqual({ policyDigest: basePut.digest, state: 'stored', kind: 'routing', surface: 'router.weights.v1', revision: 'rev-base' });
    expect(pd.candidate).toEqual({ policyDigest: candPut.digest, state: 'stored', kind: 'routing', surface: 'router.weights.v1', revision: 'rev-cand' });
    // Same-kind stored pair on the same surface — a valid policy-effect basis.
    expect(pd.assessment).toEqual({
      kind: 'routing', kind_mismatch: [], surface_match: true, policy_effect_basis: true,
    });
  });

  it('flags a stored arm document of another kind as no policy-effect basis', async () => {
    // The record is kind 'routing'; the candidate digest resolves to a
    // 'prompt' document — stored, but not a routing policy, so the pair
    // cannot underwrite a policy-effect reading of the arm deltas.
    const basePut = putPolicyDocument(policyDoc('routing', 'router.weights.v1', 'rev-base', { weights: {} }));
    const candPut = putPolicyDocument(policyDoc('prompt', 'system.fragment', 'rev-cand', { fragment: 'x' }));
    expect(basePut.ok && candPut.ok).toBe(true);
    if (!basePut.ok || !candPut.ok) return;
    journalCanary({
      base: { headSha: H('a'), policyDigest: basePut.digest },
      candidate: { headSha: H('b'), policyDigest: candPut.digest, author: 'candidate-writer' },
    });
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const pd = res.report.policy_documents;
    expect(pd.candidate.state).toBe('stored');
    expect(pd.candidate.kind).toBe('prompt');
    expect(pd.assessment.kind_mismatch).toEqual(['candidate']);
    expect(pd.assessment.surface_match).toBe(false);
    expect(pd.assessment.policy_effect_basis).toBe(false);
  });

  it('reports missing when the store reads but neither pinned digest resolves', async () => {
    const put = putPolicyDocument(policyDoc('prompt', 'system.fragment', 'rev-1', { fragment: 'unrelated' }));
    expect(put.ok).toBe(true);
    journalCanary();
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const pd = res.report.policy_documents;
    expect(pd.store_state).toBe('read');
    expect(pd.base.state).toBe('missing');
    expect(pd.candidate.state).toBe('missing');
    // Store read but neither digest resolves — answerable, no basis.
    expect(pd.assessment.policy_effect_basis).toBe(false);
  });

  it('counts corrupt store lines while still resolving the verifiable documents', async () => {
    const put = putPolicyDocument(policyDoc('routing', 'router.weights.v1', 'rev-1', { weights: {} }));
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    // One torn append after the valid row: the read keeps the verifiable
    // document, counts the corrupt line and still resolves its digest.
    writeFileSync(policyDocumentStorePath(experimentStateDir()), '{"v":1,"at":"not-a-date"}\n', { flag: 'a' });
    journalCanary({
      base: { headSha: H('a'), policyDigest: put.digest },
      candidate: { headSha: H('b'), policyDigest: D('2'), author: 'candidate-writer' },
    });
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const pd = res.report.policy_documents;
    expect(pd.store_state).toBe('read');
    expect(pd.corrupt).toBe(1);
    expect(pd.base.state).toBe('stored');
    expect(pd.candidate.state).toBe('missing');
  });

  it('prints the per-arm policy resolution and assessment lines', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('policy docs store=missing base=unknown candidate=unknown');
    expect(out).toContain('policy assessment kind=routing mismatch=[] surface_match=unknown policy_effect_basis=unknown');
  });

  it('prints a kind-mismatch note when a stored arm document names another kind', async () => {
    const basePut = putPolicyDocument(policyDoc('routing', 'router.weights.v1', 'rev-base', { weights: {} }));
    const candPut = putPolicyDocument(policyDoc('prompt', 'system.fragment', 'rev-cand', { fragment: 'x' }));
    expect(basePut.ok && candPut.ok).toBe(true);
    if (!basePut.ok || !candPut.ok) return;
    journalCanary({
      base: { headSha: H('a'), policyDigest: basePut.digest },
      candidate: { headSha: H('b'), policyDigest: candPut.digest, author: 'candidate-writer' },
    });
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('policy assessment kind=routing mismatch=[candidate]');
    expect(out).toContain("document kind(s) differ from experiment kind 'routing'");
  });
});
