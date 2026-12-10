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
import { observeExperiment, EXPERIMENT_OBSERVE_SCHEMA } from '../src/core/improve/experiment-observe.js';
import {
  advanceExperiment,
  experimentJournalPath,
  experimentRecordDigest,
  experimentStates,
  parseExperimentRecord,
  readExperimentJournal,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';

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
function journalCanaryRecord(rec: ExperimentRecord): void {
  expect(registerExperiment(experimentJournalPath(), rec).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), rec.id, BIND).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), rec.id, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), rec.id, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
}

function journalCanary(): void {
  journalCanaryRecord(record());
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
      // `arm` without lane/pool cannot join as a label — ab still tallies under arm=null.
      JSON.stringify({ event: 'finish', job: 'RQ-NOLANE', ab: ID, arm: 'candidate', exit_code: 0, outcome: 'MERGED', ts: TS }),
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
    // 4 candidate + 4 control (T1,T2,T3,T4) + placebo + nolane = 10 labeled outcomes.
    expect(r.evidence.labeled_outcomes).toBe(10);

    const c = r.arms.candidate;
    expect(c.jobs).toBe(4);
    // RQ-C4 closed unmerged still completed — a terminal verdict is a completed assignment.
    expect(c.completed).toBe(4);
    expect(c.unfinished).toBe(0);
    expect(c.finish_verdicts).toBe(4);
    expect(c.meets_min_completed).toBe(true);
    expect(c.resolved).toBe(4);
    expect(c.held).toBe(3);
    expect(c.reverted).toBe(0);
    expect(c.merge_rate).toBe(0.75);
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
  });
});

describe('metric_delta', () => {
  it('reports the candidate-minus-control delta on the registered merge-rate column', async () => {
    journalCanary();
    writeJobs([
      doneRow('RQ-C1', 'candidate'),
      doneRow('RQ-C2', 'candidate'),
      doneRow('RQ-T1', 'control'),
      doneRow('RQ-T2', 'control', { outcome: 'CLOSED' }),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta;
    expect(d.column).toBe('merge_rate');
    expect(d.candidate).toBe(1);
    expect(d.control).toBe(0.5);
    expect(d.observed_delta).toBe(0.5);
    // increase direction, predictedDelta 0.05: 0.5 >= 0.05 meets the bound.
    expect(d.bound_met).toBe(true);
    expect(d.reason).toBeNull();
  });

  it('bound_met stays false when the delta misses the declared bound', async () => {
    journalCanary();
    writeJobs([
      doneRow('RQ-C1', 'candidate'),
      doneRow('RQ-C2', 'candidate', { outcome: 'CLOSED' }),
      doneRow('RQ-T1', 'control'),
      doneRow('RQ-T2', 'control'),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta;
    expect(d.observed_delta).toBe(-0.5);
    expect(d.bound_met).toBe(false);
  });

  it('resolves the snake_case column spelling and honors decrease direction', async () => {
    journalCanaryRecord(record({
      metric: { name: 'wall_s_mean', direction: 'decrease', predictedDelta: -50 },
    }));
    writeJobs([
      doneRow('RQ-C1', 'candidate', { wall_s: 100 }),
      doneRow('RQ-C2', 'candidate', { wall_s: 100 }),
      doneRow('RQ-T1', 'control', { wall_s: 300 }),
      doneRow('RQ-T2', 'control', { wall_s: 100 }),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta;
    expect(d.column).toBe('wall_s_mean');
    expect(d.candidate).toBe(100);
    expect(d.control).toBe(200);
    expect(d.observed_delta).toBe(-100);
    // decrease direction, predictedDelta -50: -100 <= -50 meets the bound.
    expect(d.bound_met).toBe(true);
  });

  it('keeps observed_delta unknown for an unregistered metric name', async () => {
    journalCanaryRecord(record({
      metric: { name: 'tokens-total', direction: 'increase', predictedDelta: 1 },
    }));
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta;
    expect(d.column).toBeNull();
    expect(d.observed_delta).toBeNull();
    expect(d.bound_met).toBeNull();
    expect(d.reason).toBe('unregistered-metric');
  });

  it('reports arms-unreadable when the jobs ledger did not read', async () => {
    journalCanary();
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.report.arms).toBeNull();
    const d = res.report.metric_delta;
    expect(d.column).toBe('merge_rate');
    expect(d.observed_delta).toBeNull();
    expect(d.reason).toBe('arms-unreadable');
  });

  it('reports column-unmeasured when an arm never recorded the column', async () => {
    journalCanaryRecord(record({
      metric: { name: 'cost-usd-mean', direction: 'decrease', predictedDelta: -0.1 },
    }));
    writeJobs([
      doneRow('RQ-C1', 'candidate', { cost_usd: undefined }),
      doneRow('RQ-C2', 'candidate', { cost_usd: undefined }),
      doneRow('RQ-T1', 'control'),
      doneRow('RQ-T2', 'control'),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta;
    expect(d.column).toBe('cost_usd_mean');
    expect(d.candidate).toBeNull();
    expect(d.control).toBeCloseTo(0.25, 6);
    expect(d.observed_delta).toBeNull();
    expect(d.bound_met).toBeNull();
    expect(d.reason).toBe('column-unmeasured');
  });

  it('prints the metric_delta line in human output', async () => {
    journalCanary();
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain('metric_delta name=merge-rate column=merge_rate');
    expect(out).toContain('observed_delta=0');
    expect(out).toContain('bound_met=false');
  });
});
