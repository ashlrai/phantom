/**
 * improve.experiment-report — the read-only fleet-wide experiment
 * report (`phm improve experiment report`): yield + prediction-error
 * fold over the whole verified improve.experiment.v1 journal. Hermetic:
 * the journal lives under a mkdtemp ASHLR_HOME and the jobs ledger
 * under a mkdtemp runsDir; side ledgers stay missing and report their
 * own honest states through the composed observeExperiment reads.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdImprove } from '../src/cli/improve.js';
import { experimentFleetReport, EXPERIMENT_REPORT_SCHEMA } from '../src/core/improve/experiment-report.js';
import {
  advanceExperiment,
  experimentJournalPath,
  parseExperimentRecord,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const TS = '2026-01-01T00:00:00Z';
const FLOOR = 3;

function record(id: string, over: Record<string, unknown> = {}): ExperimentRecord {
  const parsed = parseExperimentRecord({
    schema: 'improve.experiment.v1',
    id,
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

function adv(id: string, event: Record<string, unknown>): void {
  const res = advanceExperiment(experimentJournalPath(), id, event as never);
  expect(res.ok).toBe(true);
}

/** Journal one experiment proposed -> expanded with a journaled observedDelta. */
function journalExpanded(id: string, over: Record<string, unknown> = {}): void {
  expect(registerExperiment(experimentJournalPath(), record(id, over)).ok).toBe(true);
  adv(id, BIND);
  adv(id, { type: 'record-eval', receipt: RECEIPT });
  adv(id, { type: 'open-canary', observation: SHADOW_OK });
  adv(id, {
    type: 'expand',
    outcome: { windowComplete: true, guardrailBreaches: 0, completedPerArm: { candidate: 4, control: 4 }, observedDelta: 0.08 },
  });
}

/** A finished jobs row stamped into an arm; every productivity field recorded. */
function doneRow(job: string, id: string, arm: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: 'finish', job, lane: 'codex', ab: id, arm,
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
  root = realpathSync(mkdtempSync(join(tmpdir(), 'phm-exp-report-')));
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

describe('phm improve experiment report usage', () => {
  it('refuses unknown options, positionals and a valueless --runs-dir', async () => {
    expect(await cmdImprove(['experiment', 'report', '--bogus'])).toBe(2);
    expect(await cmdImprove(['experiment', 'report', 'extra'])).toBe(2);
    expect(await cmdImprove(['experiment', 'report', '--runs-dir'])).toBe(2);
    expect(await cmdImprove(['experiment', 'report', '--runs-dir', '  '])).toBe(2);
    expect(errors.some((e) => e.includes('phm improve experiment report'))).toBe(true);
  });
});

describe('experimentFleetReport journal handling', () => {
  it('reports the clean empty state on a missing journal', async () => {
    const report = await experimentFleetReport({ runsDir });
    expect(report.schema).toBe(EXPERIMENT_REPORT_SCHEMA);
    expect(report.journal.state).toBe('missing');
    expect(report.experiments).toEqual([]);
    expect(report.yield.experiments).toBe(0);
    expect(report.evidence.jobs_states).toEqual([]);
    expect(await cmdImprove(['experiment', 'report', '--json'])).toBe(0);
    expect(lastJson().journal.state).toBe('missing');
  });

  it('fails closed on a corrupt journal — state reported, no experiment rows', async () => {
    mkdirSync(join(root, '.ashlr', 'improve'), { recursive: true });
    writeFileSync(experimentJournalPath(), 'this is not a journal row\n');
    const report = await experimentFleetReport({ runsDir });
    expect(report.journal.state).toBe('corrupt');
    expect(report.experiments).toEqual([]);
    expect(report.yield.experiments).toBe(0);
    expect(await cmdImprove(['experiment', 'report', '--json'])).toBe(1);
    expect(lastJson().journal.state).toBe('corrupt');
  });
});

describe('experimentFleetReport yield and prediction fold', () => {
  it('folds per-kind state yield, reached milestones and both prediction deltas', async () => {
    const A = 'exp-report-a';
    const B = 'exp-report-b';
    const C = 'exp-report-c';
    journalExpanded(A);
    // B: prompt-kind, fails eval — a negative result with no measured cohort.
    expect(registerExperiment(experimentJournalPath(), record(B, { kind: 'prompt', metric: { name: 'ci-first-pass-rate', direction: 'increase', predictedDelta: 0.1 } })).ok).toBe(true);
    adv(B, { ...BIND, reportId: 'passk-2' });
    adv(B, { type: 'fail-eval', reason: 'verdict-regressed' });
    // C: skill-kind (no per-job surface), still proposed, metric resolves no column.
    expect(registerExperiment(experimentJournalPath(), record(C, { kind: 'skill', metric: { name: 'token-efficiency', direction: 'decrease', predictedDelta: -0.2 } })).ok).toBe(true);

    // A's retained cohort: candidate 4/4 merged, control 2/4 merged -> merge_rate delta 0.5.
    writeJobs([
      doneRow('RQ-A1', A, 'candidate'), doneRow('RQ-A2', A, 'candidate'),
      doneRow('RQ-A3', A, 'candidate'), doneRow('RQ-A4', A, 'candidate'),
      doneRow('RQ-B1', A, 'control'), doneRow('RQ-B2', A, 'control'),
      doneRow('RQ-B3', A, 'control', { outcome: 'CLOSED' }), doneRow('RQ-B4', A, 'control', { outcome: 'CLOSED' }),
    ]);

    const report = await experimentFleetReport({ runsDir });
    expect(report.journal.state).toBe('read');
    expect(report.yield.experiments).toBe(3);
    expect(report.yield.journal_rows).toBe(9);
    expect(report.yield.by_state).toMatchObject({ proposed: 1, failed: 1, expanded: 1 });
    expect(report.yield.by_kind.routing.total).toBe(1);
    expect(report.yield.by_kind.routing.by_state.expanded).toBe(1);
    expect(report.yield.by_kind.prompt.by_state.failed).toBe(1);
    expect(report.yield.by_kind.skill.by_state.proposed).toBe(1);
    expect(report.yield.by_kind.loop.total).toBe(0);
    expect(report.yield.ever_reached).toMatchObject({ proposed: 3, evaluating: 2, shadow: 1, canary: 1, expanded: 1 });
    expect(report.yield.with_journaled_outcome).toBe(1);
    expect(report.yield.with_measured_cohort).toBe(1);
    expect(report.yield.metric_column_unresolved).toEqual([C]);
    expect(report.yield.prediction.journaled).toEqual({ measured: 1, bound_met: 1, bound_missed: 0 });
    expect(report.yield.prediction.measured).toEqual({ measured: 1, bound_met: 1, bound_missed: 0 });
    expect(report.evidence.jobs_states).toEqual(['read']);

    const a = report.experiments.find((e) => e.id === A);
    expect(a).toBeDefined();
    expect(a!.kind).toBe('routing');
    expect(a!.state).toBe('expanded');
    expect(a!.job_surface).toBe(true);
    expect(a!.candidate_permille).toBe(900);
    expect(a!.metric_column).toBe('merge_rate');
    expect(a!.journal.rows).toBe(5);
    expect(a!.journal.reached).toEqual(['proposed', 'evaluating', 'shadow', 'canary', 'expanded']);
    expect(a!.outcome.observed_delta).toBe(0.08);
    expect(a!.prediction.journaled).toEqual({ observed_delta: 0.08, delta_minus_predicted: 0.03, bound_met: true });
    expect(a!.prediction.measured).not.toBeNull();
    expect(a!.prediction.measured!.column).toBe('merge_rate');
    expect(a!.prediction.measured!.observed_delta).toBeCloseTo(0.5, 6);
    expect(a!.prediction.measured!.delta_minus_predicted).toBeCloseTo(0.45, 6);
    expect(a!.prediction.measured!.bound_met).toBe(true);
    expect(a!.prediction.measured!.candidate_n).toBe(4);
    expect(a!.prediction.measured!.control_n).toBe(4);
    expect(a!.measurement!.labeled_outcomes).toBe(8);
    expect(a!.measurement!.candidate.merge_rate).toBe(1);
    expect(a!.measurement!.control.merge_rate).toBe(0.5);
    // No policy-document store exists on this home: both arm digests
    // resolve 'unknown', so the basis question is unanswerable — null,
    // never a guessed verdict.
    expect(a!.measurement!.policy_effect_basis).toBeNull();

    const b = report.experiments.find((e) => e.id === B);
    expect(b!.state).toBe('failed');
    expect(b!.kind).toBe('prompt');
    expect(b!.outcome.reason).toBe('verdict-regressed');
    expect(b!.prediction.journaled).toBeNull();
    // Column resolved but no labeled cohort: the measured block exists with null delta, never a fabricated 0.
    expect(b!.prediction.measured).not.toBeNull();
    expect(b!.prediction.measured!.observed_delta).toBeNull();
    expect(b!.prediction.measured!.bound_met).toBeNull();
    expect(b!.measurement!.labeled_outcomes).toBe(0);

    const c = report.experiments.find((e) => e.id === C);
    expect(c!.state).toBe('proposed');
    expect(c!.kind).toBe('skill');
    expect(c!.job_surface).toBe(false);
    expect(c!.metric_column).toBeNull();
    expect(c!.prediction.measured).toBeNull();
    expect(c!.candidate_permille).toBe(0);

    expect(await cmdImprove(['experiment', 'report', '--runs-dir', runsDir, '--json'])).toBe(0);
    const cli = lastJson();
    expect(cli.schema).toBe(EXPERIMENT_REPORT_SCHEMA);
    expect(cli.yield.experiments).toBe(3);
  });

  it('reports measurement_note when the jobs ledger did not read', async () => {
    const A = 'exp-report-d';
    journalExpanded(A);
    const report = await experimentFleetReport({ runsDir });
    const a = report.experiments.find((e) => e.id === A);
    expect(a!.measurement).toBeNull();
    expect(a!.measurement_note).toBe('jobs-ledger-missing');
    expect(a!.prediction.measured).toBeNull();
    expect(report.evidence.jobs_states).toEqual(['missing']);
    // The journaled prediction still publishes — it needs no jobs evidence.
    expect(a!.prediction.journaled!.bound_met).toBe(true);
  });
});
