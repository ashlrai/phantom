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
import { observeExperiment, experimentObservedDelta, normalizeExperimentMetricName, EXPERIMENT_OBSERVE_SCHEMA, type ExperimentArmEvidence } from '../src/core/improve/experiment-observe.js';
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
function journalCanary(rec: ExperimentRecord = record()): void {
  expect(registerExperiment(experimentJournalPath(), rec).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), ID, BIND).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), ID, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(experimentJournalPath(), ID, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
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
    expect(res.report.metric_delta).toBeNull();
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

    // The declared 'merge-rate' metric resolves to the merge_rate column:
    // candidate 0.75 - control 1.0 = -0.25, each arm's resolved coverage beside it.
    const d = r.metric_delta;
    expect(d.metric).toBe('merge-rate');
    expect(d.resolution).toBe('resolved');
    expect(d.column).toBe('merge_rate');
    expect(d.candidate_value).toBe(0.75);
    expect(d.control_value).toBe(1);
    expect(d.candidate_coverage).toBe(4);
    expect(d.control_coverage).toBe(2);
    expect(d.observed_delta).toBeCloseTo(-0.25, 6);
    expect(d.reason).toBeNull();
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
    expect(out).toContain('metric_delta merge-rate: candidate=1 control=1 observed_delta=0 (merge_rate; coverage 1/1)');
  });
});

describe('metric_delta — declared metric bound to a measured column', () => {
  function armEvidence(over: Partial<ExperimentArmEvidence> = {}): ExperimentArmEvidence {
    return {
      jobs: 0, completed: 0, unfinished: 0, finish_verdicts: 0, task_outcomes: 0,
      meets_min_completed: false, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null, wall_known: 0, wall_s_mean: null,
      ...over,
    };
  }

  it('normalizes declared names case- and separator-insensitively', () => {
    expect(normalizeExperimentMetricName('merge-rate')).toBe('merge-rate');
    expect(normalizeExperimentMetricName('merge_rate')).toBe('merge-rate');
    expect(normalizeExperimentMetricName('Merge Rate')).toBe('merge-rate');
    expect(normalizeExperimentMetricName('CI-FIRST-PASS-RATE')).toBe('ci-first-pass-rate');
    expect(normalizeExperimentMetricName('  cost  usd   mean ')).toBe('cost-usd-mean');
    expect(normalizeExperimentMetricName('wall.s.mean!')).toBe('wall-s-mean');
  });

  it('resolves registered names to candidate-minus-control on the mapped column', () => {
    const candidate = armEvidence({ resolved: 8, held: 6, merge_rate: 0.75, ci_first_pass_known: 8, ci_first_pass_rate: 0.5, cost_known: 8, cost_usd_mean: 0.4, wall_known: 8, wall_s_mean: 120 });
    const control = armEvidence({ resolved: 8, held: 4, merge_rate: 0.5, ci_first_pass_known: 8, ci_first_pass_rate: 0.75, cost_known: 8, cost_usd_mean: 0.6, wall_known: 8, wall_s_mean: 100 });
    for (const [name, column, delta] of [
      ['merge-rate', 'merge_rate', 0.25],
      ['ci-first-pass-rate', 'ci_first_pass_rate', -0.25],
      ['cost-usd-mean', 'cost_usd_mean', -0.2],
      ['wall-s-mean', 'wall_s_mean', 20],
    ] as const) {
      const d = experimentObservedDelta(name, candidate, control);
      expect(d.resolution).toBe('resolved');
      expect(d.column).toBe(column);
      expect(d.observed_delta).toBeCloseTo(delta, 6);
      expect(d.reason).toBeNull();
    }
  });

  it('keeps observed_delta null for unregistered names and uncovered arms', () => {
    const candidate = armEvidence({ resolved: 4, held: 3, merge_rate: 0.75 });
    const control = armEvidence({ resolved: 4, held: 4, merge_rate: 1 });
    const unregistered = experimentObservedDelta('durable-completions-per-assignment', candidate, control);
    expect(unregistered.resolution).toBe('unregistered-metric');
    expect(unregistered.column).toBeNull();
    expect(unregistered.observed_delta).toBeNull();
    expect(unregistered.reason).toBe('metric-name-not-registered');

    // merge_rate needs resolved coverage on both arms; a verdict-free arm stays unmeasured.
    const unmeasured = experimentObservedDelta('merge-rate', candidate, armEvidence());
    expect(unmeasured.resolution).toBe('unmeasured');
    expect(unmeasured.column).toBe('merge_rate');
    expect(unmeasured.candidate_value).toBe(0.75);
    expect(unmeasured.control_value).toBeNull();
    expect(unmeasured.observed_delta).toBeNull();
    expect(unmeasured.reason).toBe('arm-coverage-missing');

    // A registered rate whose denominator recorded nothing is equally unknown.
    const noCoverage = experimentObservedDelta('cost-usd-mean', armEvidence({ cost_known: 0, cost_usd_mean: null }), control);
    expect(noCoverage.resolution).toBe('unmeasured');
    expect(noCoverage.observed_delta).toBeNull();
  });

  it('reports unregistered-metric end to end without inventing a delta', async () => {
    journalCanary(record({ metric: { name: 'durable-completions-per-assignment', direction: 'increase', predictedDelta: 0.03 } }));
    writeJobs([doneRow('RQ-C1', 'candidate'), doneRow('RQ-T1', 'control')]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta!;
    expect(d.metric).toBe('durable-completions-per-assignment');
    expect(d.resolution).toBe('unregistered-metric');
    expect(d.observed_delta).toBeNull();
  });

  it('reports unmeasured end to end when the mapped column has no coverage', async () => {
    journalCanary(record({ metric: { name: 'wall-s-mean', direction: 'decrease', predictedDelta: -10 } }));
    // wall_s omitted entirely — the wall column records no coverage on either arm.
    writeJobs([
      doneRow('RQ-C1', 'candidate', { wall_s: undefined }),
      doneRow('RQ-T1', 'control', { wall_s: undefined }),
    ]);
    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const d = res.report.metric_delta!;
    expect(d.resolution).toBe('unmeasured');
    expect(d.column).toBe('wall_s_mean');
    expect(d.candidate_coverage).toBe(0);
    expect(d.control_coverage).toBe(0);
    expect(d.observed_delta).toBeNull();
    expect(d.reason).toBe('arm-coverage-missing');
  });
});
