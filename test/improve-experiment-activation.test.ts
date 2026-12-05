/**
 * improve.activation — the deterministic per-task arm assignment for
 * improve.experiment.v1 records in live exposure. Hermetic: journal
 * fixtures live in mkdtemp dirs; the pure decision path touches nothing.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPERIMENT_ASSIGNMENT_BATCH_MAX,
  EXPERIMENT_ASSIGNMENT_PLAN_SCHEMA,
  EXPERIMENT_ASSIGNMENT_SCHEMA,
  experimentArmForTask,
  experimentAssignmentBucket,
  planExperimentAssignments,
  readExperimentAssignment,
  readExperimentAssignmentPlan,
} from '../src/core/improve/activation.js';
import {
  EXPERIMENT_SCHEMA,
  advanceExperiment,
  experimentJournalPath,
  parseExperimentRecord,
  registerExperiment,
  type ExperimentRecord,
} from '../src/core/improve/experiments.js';

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'phm-act-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const H = (c: string) => c.repeat(40).slice(0, 40);
const D = (c: string) => c.repeat(64).slice(0, 64);
const ID = 'exp-act-1';

function record(over: Record<string, unknown> = {}): ExperimentRecord {
  const parsed = parseExperimentRecord({
    schema: EXPERIMENT_SCHEMA,
    id: ID,
    ownerScope: 'phantom-fleet',
    dataClass: 'public',
    kind: 'routing',
    state: 'proposed',
    base: { headSha: H('a'), policyDigest: D('1') },
    candidate: { headSha: H('b'), policyDigest: D('2'), author: 'candidate-writer' },
    eval: { datasetDigest: null, verifierDigest: null, reportId: null },
    metric: { name: 'merge-rate', direction: 'increase', predictedDelta: 0.05 },
    allocation: { candidatePermille: 0, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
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
const CANARY_OK = {
  windowComplete: true,
  guardrailBreaches: 0,
  completedPerArm: { candidate: 40, control: 41 },
  observedDelta: 0.06,
};

function canaryRecord(): ExperimentRecord {
  return record({
    state: 'canary',
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 50, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

function expandedRecord(): ExperimentRecord {
  return record({
    state: 'expanded',
    eval: EVAL_BOUND,
    allocation: { candidatePermille: 900, holdoutPermille: 100, minCompletedPerArm: 40, canaryPermille: 50, expandedPermille: 900 },
  });
}

function journalTo(state: 'canary' | 'expanded'): { dir: string; journalPath: string } {
  const dir = tmp();
  const journalPath = experimentJournalPath(dir);
  expect(registerExperiment(journalPath, record()).ok).toBe(true);
  expect(advanceExperiment(journalPath, ID, BIND).ok).toBe(true);
  expect(advanceExperiment(journalPath, ID, { type: 'record-eval', receipt: RECEIPT }).ok).toBe(true);
  expect(advanceExperiment(journalPath, ID, { type: 'open-canary', observation: SHADOW_OK }).ok).toBe(true);
  if (state === 'expanded') {
    expect(advanceExperiment(journalPath, ID, { type: 'expand', outcome: CANARY_OK }).ok).toBe(true);
  }
  return { dir, journalPath };
}

describe('experimentAssignmentBucket', () => {
  it('is deterministic, bounded and salted by experiment id', () => {
    const a = experimentAssignmentBucket(ID, 'task-1');
    expect(a).toBe(experimentAssignmentBucket(ID, 'task-1'));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(1000);
    expect(experimentAssignmentBucket('exp-other', 'task-1')).not.toBe(a);
  });
});

describe('experimentArmForTask', () => {
  it('refuses malformed task ids', () => {
    expect(experimentArmForTask(canaryRecord(), '').ok).toBe(false);
    expect(experimentArmForTask(canaryRecord(), 'x'.repeat(257)).ok).toBe(false);
    expect(experimentArmForTask(canaryRecord(), 'bad\nid').ok).toBe(false);
    // @ts-expect-error runtime guard for non-string input
    expect(experimentArmForTask(canaryRecord(), 42).ok).toBe(false);
  });

  it('assigns no arm outside live exposure', () => {
    for (const state of ['proposed', 'evaluating', 'shadow', 'contained', 'closed', 'failed'] as const) {
      const r = record({
        state,
        eval: state === 'proposed' ? { datasetDigest: null, verifierDigest: null, reportId: null } : EVAL_BOUND,
      });
      const d = experimentArmForTask(r, 'task-1');
      expect(d.ok).toBe(true);
      if (d.ok) {
        expect(d.arm).toBe('none');
        expect(d.candidatePermille).toBe(0);
        expect(d.labels).toBeNull();
      }
    }
  });

  it('splits canary exposure into candidate and control at the declared permille', () => {
    const r = canaryRecord();
    const taskIds = Array.from({ length: 1000 }, (_, i) => `task-${i}`);
    let candidate = 0;
    let control = 0;
    for (const taskId of taskIds) {
      const d = experimentArmForTask(r, taskId);
      expect(d.ok).toBe(true);
      if (!d.ok) continue;
      expect(d.bucket).toBe(experimentAssignmentBucket(ID, taskId));
      expect(d.arm).toBe(d.bucket < 50 ? 'candidate' : 'control');
      if (d.arm === 'candidate') {
        candidate += 1;
        expect(d.labels).toEqual({ ab: ID, arm: 'candidate' });
      } else {
        control += 1;
        expect(d.labels).toEqual({ ab: ID, arm: 'control' });
      }
    }
    expect(candidate + control).toBe(1000);
    // 5% canary over 1000 draws: expected 50, allow hash variance.
    expect(candidate).toBeGreaterThanOrEqual(25);
    expect(candidate).toBeLessThanOrEqual(75);
  });

  it('keeps arm assignment prefix-stable when exposure expands', () => {
    const canary = canaryRecord();
    const expanded = expandedRecord();
    const taskIds = Array.from({ length: 500 }, (_, i) => `stable-${i}`);
    for (const taskId of taskIds) {
      const c = experimentArmForTask(canary, taskId);
      const e = experimentArmForTask(expanded, taskId);
      expect(c.ok && e.ok).toBe(true);
      if (!c.ok || !e.ok) continue;
      expect(c.bucket).toBe(e.bucket);
      // A canary candidate stays candidate at expansion; control may promote.
      if (c.arm === 'candidate') expect(e.arm).toBe('candidate');
      if (e.arm === 'control') expect(c.arm).toBe('control');
    }
  });
});

describe('readExperimentAssignment', () => {
  it('refuses unknown experiments and malformed task ids', () => {
    const { journalPath } = journalTo('canary');
    const missing = readExperimentAssignment({ journalPath, id: 'exp-nope', taskId: 't-1' });
    expect(missing.state).toBe('refused');
    if (missing.state === 'refused') expect(missing.reason).toBe('unknown-experiment');
    const bad = readExperimentAssignment({ journalPath, id: ID, taskId: '' });
    expect(bad.state).toBe('refused');
    if (bad.state === 'refused') expect(bad.reason).toBe('invalid-task-id');
  });

  it('reports a missing journal as unknown-experiment and a corrupt one as journal-corrupt', () => {
    const dir = tmp();
    const missing = readExperimentAssignment({ journalPath: join(dir, 'experiments.jsonl'), id: ID, taskId: 't-1' });
    expect(missing.state).toBe('refused');
    if (missing.state === 'refused') {
      expect(missing.reason).toBe('unknown-experiment');
      expect(missing.journalState).toBe('missing');
    }
    const { journalPath } = journalTo('canary');
    writeFileSync(journalPath, '{not json\n');
    const corrupt = readExperimentAssignment({ journalPath, id: ID, taskId: 't-1' });
    expect(corrupt.state).toBe('refused');
    if (corrupt.state === 'refused') expect(corrupt.reason).toBe('journal-corrupt');
  });

  it('assigns arms from the verified journaled record', () => {
    const { journalPath } = journalTo('canary');
    const res = readExperimentAssignment({ journalPath, id: ID, taskId: 'task-7' });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    const a = res.assignment;
    expect(a.schema).toBe(EXPERIMENT_ASSIGNMENT_SCHEMA);
    expect(a.experimentId).toBe(ID);
    expect(a.state).toBe('canary');
    expect(a.candidatePermille).toBe(50);
    expect(a.arm).toBe(a.bucket < 50 ? 'candidate' : 'control');
    expect(a.candidatePolicyDigest).toBe(D('2'));
    expect(a.basePolicyDigest).toBe(D('1'));
    expect(a.recordDigest).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('planExperimentAssignments', () => {
  it('counts arms over a cohort and emits per-task labels', () => {
    const taskIds = Array.from({ length: 200 }, (_, i) => `cohort-${i}`);
    const res = planExperimentAssignments(canaryRecord(), taskIds);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const p = res.plan;
    expect(p.schema).toBe(EXPERIMENT_ASSIGNMENT_PLAN_SCHEMA);
    expect(p.experimentId).toBe(ID);
    expect(p.state).toBe('canary');
    expect(p.candidatePermille).toBe(50);
    expect(p.total).toBe(200);
    expect(p.counts.candidate + p.counts.control + p.counts.none).toBe(200);
    expect(p.counts.none).toBe(0);
    expect(p.assignments).toHaveLength(200);
    expect(p.assignments[0]!.taskId).toBe('cohort-0');
    for (const entry of p.assignments) {
      expect(entry.labels === null).toBe(entry.arm === 'none');
      if (entry.arm !== 'none') expect(entry.labels!.ab).toBe(ID);
    }
  });

  it('assigns every task none when the record has no live exposure', () => {
    const res = planExperimentAssignments(record(), ['a', 'b', 'c']);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.counts).toEqual({ candidate: 0, control: 0, none: 3 });
    expect(res.plan.assignments.every((a) => a.labels === null)).toBe(true);
  });

  it('refuses empty, oversized and malformed cohorts', () => {
    expect(planExperimentAssignments(canaryRecord(), []).ok).toBe(false);
    // @ts-expect-error runtime guard for non-array input
    expect(planExperimentAssignments(canaryRecord(), 'task-1').ok).toBe(false);
    const tooMany = Array.from({ length: EXPERIMENT_ASSIGNMENT_BATCH_MAX + 1 }, (_, i) => `t-${i}`);
    const big = planExperimentAssignments(canaryRecord(), tooMany);
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.reason).toBe('too-many-task-ids');
    const bad = planExperimentAssignments(canaryRecord(), ['ok', '', 'also-ok']);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toBe('invalid-task-id at index 1');
  });
});

describe('readExperimentAssignmentPlan', () => {
  it('plans a cohort from the verified journal and refuses unknown experiments', () => {
    const { journalPath } = journalTo('expanded');
    const res = readExperimentAssignmentPlan({ journalPath, id: ID, taskIds: ['x-1', 'x-2', 'x-3'] });
    expect(res.state).toBe('read');
    if (res.state !== 'read') return;
    expect(res.plan.state).toBe('expanded');
    expect(res.plan.candidatePermille).toBe(900);
    const unknown = readExperimentAssignmentPlan({ journalPath, id: 'exp-nope', taskIds: ['x-1'] });
    expect(unknown.state).toBe('refused');
    if (unknown.state === 'refused') expect(unknown.reason).toBe('unknown-experiment');
  });
});
