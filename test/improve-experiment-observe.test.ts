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
function journalCanary(over: Record<string, unknown> = {}): void {
  const base = record(over);
  expect(registerExperiment(experimentJournalPath(), base).ok).toBe(true);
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
    expect(res.report.experiment.id).toBe(ID);
    expect(res.report.experiment.state).toBe('canary');
    expect(res.report.experiment.candidatePermille).toBe(50);
    expect(res.report.experiment.jobSurface).toBe(true);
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
  });

  it('folds the joined review evidence into per-arm advisory columns', async () => {
    journalCanary();
    const ashlar = join(root, '.ashlr');
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    mkdirSync(join(ashlar, 'devin'), { recursive: true });
    // Each job claims exactly one PR so the standing-claim join resolves;
    // the review rows name the same owner/repo#n keys at or before the
    // recorded merge stamps.
    writeJobs([
      JSON.stringify({ job: 'RQ-C1', event: 'claim', lane: 'codex', repo: 'phantom', pr_url: 'https://github.com/ashlrai/phantom/pull/42', ab: ID, arm: 'candidate', ts: '2026-11-01T00:00:00Z' }),
      JSON.stringify({ job: 'RQ-C1', lane: 'codex', phase: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/42', ab: ID, arm: 'candidate', ts: '2026-11-01T01:00:00Z', mergedAt: '2026-11-01T02:00:00Z', exit_code: 0, wall_s: 100, cost_usd: 0.25, ci_first_pass: true }),
      JSON.stringify({ job: 'RQ-T1', event: 'claim', lane: 'codex', repo: 'phantom', pr_url: 'https://github.com/ashlrai/phantom/pull/43', ab: ID, arm: 'control', ts: '2026-11-01T00:10:00Z' }),
      JSON.stringify({ job: 'RQ-T1', lane: 'codex', phase: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/43', ab: ID, arm: 'control', ts: '2026-11-01T01:10:00Z', mergedAt: '2026-11-01T02:10:00Z', exit_code: 0, wall_s: 200, cost_usd: 0.5, ci_first_pass: false }),
      // A third candidate job whose PR drew no review rows — its arm's
      // review coverage stays honest about the missing joins.
      JSON.stringify({ job: 'RQ-C2', event: 'claim', lane: 'codex', repo: 'phantom', pr_url: 'https://github.com/ashlrai/phantom/pull/44', ab: ID, arm: 'candidate', ts: '2026-11-01T00:20:00Z' }),
      JSON.stringify({ job: 'RQ-C2', lane: 'codex', phase: 'MERGED', pr_url: 'https://github.com/ashlrai/phantom/pull/44', ab: ID, arm: 'candidate', ts: '2026-11-01T01:20:00Z', mergedAt: '2026-11-01T02:20:00Z', exit_code: 0, wall_s: 150, cost_usd: 0.3, ci_first_pass: true }),
    ]);
    const head = 'a'.repeat(40);
    writeFileSync(join(ashlar, 'fleet', 'cross-review.jsonl'), [
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: '2026-11-01T00:30:00Z',
        repo: 'ashlrai/phantom', pr: 42, prUrl: 'https://github.com/ashlrai/phantom/pull/42',
        reviewedHeadSha: head, diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'approve', reasons: ['correct-and-scoped'], failure: null, skippedFor: [],
      }),
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: '2026-11-01T00:40:00Z',
        repo: 'ashlrai/phantom', pr: 43, prUrl: 'https://github.com/ashlrai/phantom/pull/43',
        reviewedHeadSha: head, diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'reject', reasons: ['missing-tests'], failure: null, skippedFor: [],
      }),
    ].join('\n'));
    writeFileSync(join(ashlar, 'devin', 'review-signals.jsonl'), [
      JSON.stringify({
        v: 1, at: '2026-11-01T00:35:00Z', repo: 'ashlrai/phantom', number: 42,
        headSha: head, key: `ashlrai/phantom#42@${head}`, state: 'triggered',
        findingsCount: 4, findingsSampled: 2,
        engine: 'devin', model: null, family: null, seatId: null,
      }),
      JSON.stringify({
        v: 1, at: '2026-11-01T00:45:00Z', repo: 'ashlrai/phantom', number: 43,
        headSha: head, key: `ashlrai/phantom#43@${head}`, state: 'refused',
        findingsCount: null, findingsSampled: 0,
        engine: 'devin', model: null, family: null, seatId: null,
      }),
    ].join('\n'));

    const res = await observeExperiment({ id: ID, runsDir });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const c = res.report.arms!.candidate;
    expect(c.jobs).toBe(2);
    // One of two candidate PRs drew a recorded verdict — coverage is 1,
    // never implied across the unreviewed PR.
    expect(c.cross_review_known).toBe(1);
    expect(c.cross_review).toEqual({ approve: 1, reject: 0, failed: 0, skipped: 0 });
    expect(c.review_load_known).toBe(1);
    expect(c.review_load).toEqual({ triggered: 1, refused: 0, findings_mean: 4 });
    const t = res.report.arms!.control;
    expect(t.cross_review_known).toBe(1);
    expect(t.cross_review).toEqual({ approve: 0, reject: 1, failed: 0, skipped: 0 });
    expect(t.review_load_known).toBe(1);
    expect(t.review_load).toEqual({ triggered: 0, refused: 1, findings_mean: null });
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
    expect(res.report.experiment.candidatePermille).toBe(50);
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

  it('prints the no-per-job-surface note for a kind the stamp writer never allocates', async () => {
    journalCanary({ kind: 'loop' });
    expect(await cmdImprove(['experiment', 'observe', ID, '--runs-dir', runsDir])).toBe(0);
    const out = logs.join('\n');
    expect(out).toContain(`${ID} canary loop`);
    expect(out).toContain("kind 'loop' has no per-job dispatch surface");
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
});
