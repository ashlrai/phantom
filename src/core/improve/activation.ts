/**
 * improve.activation — the deterministic per-task arm assignment for
 * improve.experiment.v1 records holding live exposure (canary/expanded).
 * This is the allocator the recursive-self-improvement strategy's step 4
 * specifies — "assign a stable randomized canary of eligible public tasks
 * by task ID" (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md,
 * "Shadow, canary, expand") — and the activation.ts the "Proposed
 * interfaces" section named. experiments.ts journals and authorizes
 * exposure; this module decides, for one eligible task id, which arm the
 * experiment puts it in.
 *
 * Arm semantics (the record's own allocation fields, nothing invented):
 *
 *   - candidatePermille = authorizedCandidatePermille(record): the live
 *     candidate share the journaled state earned (canaryPermille in
 *     canary, expandedPermille in expanded, 0 everywhere else).
 *   - bucket = experimentAssignmentBucket(id, taskId): a stable sha256
 *     draw in [0, 1000), fixed per (experiment, task) pair.
 *   - arm 'candidate' when bucket < candidatePermille, else 'control'.
 *     Every eligible task not drawn candidate runs the unchanged base
 *     policy as the control arm — "the current policy as control" — so
 *     the canary's control cohort is the whole eligible remainder and
 *     powers completedPerArm fastest. The record's own invariant
 *     (expandedPermille + holdoutPermille <= 1000) then guarantees at
 *     least holdoutPermille of the bucket space can never be candidate:
 *     the permanent control share the strategy says to retain.
 *   - arm 'none' when the record grants no exposure (candidatePermille
 *     0 — proposed/evaluating/shadow/contained/closed/failed). 'none'
 *     carries no labels: pre-exposure and withdrawn work must not be
 *     stamped into the experiment's measured cohorts.
 *
 * Prefix stability: buckets are fixed per (experiment id, task id), so
 * raising candidatePermille (canary -> expanded) only ever ADDS tasks to
 * the candidate arm — a task's arm never flips once assigned, and the
 * canary cohort is a strict subset of the expanded cohort.
 *
 * The labels are the dispatch vocabulary the fleet already records:
 * `ab=<experimentId> arm=<candidate|control>` is exactly what
 * contrib/mac/dispatchd.py copies off a router-queue line onto the
 * jobs.jsonl row, and what src/core/router/experiment-arms.ts folds into
 * per-arm outcome tallies. Stamping those labels is what turns arm
 * assignment into the completedPerArm evidence expand requires — this
 * module emits them; the queue/dispatch writer that applies them is the
 * remaining consumer (see experiment-backlog.ts).
 *
 * Honesty rules, same as experiments.ts:
 *  - Deterministic and pure: the same (record, taskId) always draws the
 *    same arm; no clocks, no randomness, no I/O in the decision path.
 *  - Fail-closed reads: a missing/corrupt journal or an unknown
 *    experiment id refuses; it never guesses an arm.
 *  - This module assigns arms only. It does not dispatch, does not
 *    resolve which policy document a digest names (that is the
 *    active-policy pointer's job via readActivePolicy), and does not
 *    itself count completions — it emits the labels the existing
 *    outcome folds already tally.
 */
import { createHash } from 'node:crypto';
import {
  authorizedCandidatePermille,
  experimentRecordDigest,
  experimentStates,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentKind,
  type ExperimentRecord,
  type ExperimentState,
} from './experiments.js';

export const EXPERIMENT_ASSIGNMENT_SCHEMA = 'improve.experiment-assignment.v1';
export const EXPERIMENT_ASSIGNMENT_PLAN_SCHEMA = 'improve.experiment-assignment-plan.v1';

/** Bounded identifier shape for task ids — the same printable-text rule records use. */
export const EXPERIMENT_TASK_ID_MAX = 256;
/** Whole-batch bound for a plan preview; past it the plan refuses, never truncates. */
export const EXPERIMENT_ASSIGNMENT_BATCH_MAX = 4096;

export type ExperimentArm = 'candidate' | 'control' | 'none';
/** The two measured arms — the only values the ab=/arm= label vocabulary records. */
export type ExperimentMeasuredArm = 'candidate' | 'control';

/** Printable bounded task id: 1-256 chars, no control characters. */
const boundedTaskId = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= EXPERIMENT_TASK_ID_MAX &&
  [...v].every((ch) => {
    const cp = ch.codePointAt(0)!;
    return cp >= 0x20 && cp !== 0x7f;
  });

/**
 * The stable permille bucket a task id draws for one experiment:
 * sha256(`<experimentId>\n<taskId>`), first 32 bits mod 1000. Fixed per
 * (experiment, task) pair across processes and runs; the experiment id
 * salts the draw so two experiments never correlate arms on the same
 * task ids.
 */
export function experimentAssignmentBucket(experimentId: string, taskId: string): number {
  const digest = createHash('sha256').update(`${experimentId}\n${taskId}`, 'utf8').digest();
  return digest.readUInt32BE(0) % 1000;
}

export interface ExperimentArmLabels {
  /** The `ab=` attribute value — the experiment id, already EXPERIMENT_ID_RE-safe. */
  ab: string;
  /** The `arm=` attribute value dispatch stamps and the outcome fold tallies. */
  arm: ExperimentMeasuredArm;
}

export type ExperimentArmDecision =
  | {
      ok: true;
      arm: ExperimentArm;
      bucket: number;
      /** authorizedCandidatePermille(record) — the live share that decided the arm. */
      candidatePermille: number;
      /** ab=/arm= label pair for measured arms; null when the arm is 'none'. */
      labels: ExperimentArmLabels | null;
    }
  | { ok: false; reason: 'invalid-task-id' };

/**
 * The pure arm decision for one task id against one journaled record.
 * 'candidate'/'control' only when the record's state authorizes live
 * exposure; 'none' (no labels) in every other state.
 */
export function experimentArmForTask(record: ExperimentRecord, taskId: string): ExperimentArmDecision {
  if (!boundedTaskId(taskId)) return { ok: false, reason: 'invalid-task-id' };
  const bucket = experimentAssignmentBucket(record.id, taskId);
  const candidatePermille = authorizedCandidatePermille(record);
  if (candidatePermille <= 0) {
    return { ok: true, arm: 'none', bucket, candidatePermille, labels: null };
  }
  const arm: ExperimentMeasuredArm = bucket < candidatePermille ? 'candidate' : 'control';
  return { ok: true, arm, bucket, candidatePermille, labels: { ab: record.id, arm } };
}

// ---------------------------------------------------------------------------
// Assignment view (read-only, journal-verified)
// ---------------------------------------------------------------------------

export interface ExperimentAssignment {
  schema: typeof EXPERIMENT_ASSIGNMENT_SCHEMA;
  experimentId: string;
  kind: ExperimentKind;
  state: ExperimentState;
  taskId: string;
  arm: ExperimentArm;
  /** The stable permille bucket the task drew, in [0, 1000). */
  bucket: number;
  /** Live candidate share that produced the arm (0 outside exposure). */
  candidatePermille: number;
  /** ab=/arm= dispatch labels for measured arms; null for 'none'. */
  labels: ExperimentArmLabels | null;
  /** candidate.policyDigest — the policy the candidate arm would run. */
  candidatePolicyDigest: string;
  /** base.policyDigest — the unchanged policy the control arm runs. */
  basePolicyDigest: string;
  /** experimentRecordDigest of the journaled record the arm came from. */
  recordDigest: string;
}

export type ExperimentAssignmentRead =
  | {
      state: 'read';
      journalPath: string;
      journalState: ExperimentJournalRead['state'];
      assignment: ExperimentAssignment;
    }
  | {
      state: 'refused';
      reason: string;
      journalPath: string;
      journalState: ExperimentJournalRead['state'];
    };

function assignmentOf(record: ExperimentRecord, taskId: string): ExperimentAssignment | null {
  const decision = experimentArmForTask(record, taskId);
  if (!decision.ok) return null;
  return {
    schema: EXPERIMENT_ASSIGNMENT_SCHEMA,
    experimentId: record.id,
    kind: record.kind,
    state: record.state,
    taskId,
    arm: decision.arm,
    bucket: decision.bucket,
    candidatePermille: decision.candidatePermille,
    labels: decision.labels,
    candidatePolicyDigest: record.candidate.policyDigest,
    basePolicyDigest: record.base.policyDigest,
    recordDigest: experimentRecordDigest(record),
  };
}

/**
 * Read-only arm lookup: resolve the journaled record for `id` on an
 * intact chain and assign `taskId`. Missing journal yields
 * 'unknown-experiment'; corrupt/unreadable/oversized journals and bad
 * task ids refuse — never a guessed arm.
 */
export function readExperimentAssignment(opts: {
  journalPath: string;
  id: string;
  taskId: string;
}): ExperimentAssignmentRead {
  const journal = readExperimentJournal(opts.journalPath);
  const base = { journalPath: opts.journalPath, journalState: journal.state };
  if (!boundedTaskId(opts.taskId)) {
    return { state: 'refused', reason: 'invalid-task-id', ...base };
  }
  if (journal.state !== 'read' && journal.state !== 'missing') {
    return { state: 'refused', reason: `journal-${journal.state}`, ...base };
  }
  const record = experimentStates(journal).get(opts.id);
  if (!record) return { state: 'refused', reason: 'unknown-experiment', ...base };
  const assignment = assignmentOf(record, opts.taskId);
  if (!assignment) return { state: 'refused', reason: 'invalid-task-id', ...base };
  return { state: 'read', ...base, assignment };
}

// ---------------------------------------------------------------------------
// Cohort plan (read-only batch preview)
// ---------------------------------------------------------------------------

export interface ExperimentAssignmentPlanEntry {
  taskId: string;
  arm: ExperimentArm;
  bucket: number;
  labels: ExperimentArmLabels | null;
}

export interface ExperimentAssignmentPlan {
  schema: typeof EXPERIMENT_ASSIGNMENT_PLAN_SCHEMA;
  experimentId: string;
  kind: ExperimentKind;
  state: ExperimentState;
  candidatePermille: number;
  /** Input task ids seen (callers pass unique eligible ids; duplicates count twice). */
  total: number;
  counts: { candidate: number; control: number; none: number };
  recordDigest: string;
  /** Per-task arms in input order — the labels a dispatch writer would stamp. */
  assignments: ExperimentAssignmentPlanEntry[];
}

export type ExperimentAssignmentPlanResult =
  | { ok: true; plan: ExperimentAssignmentPlan }
  | { ok: false; reason: string };

/**
 * Assign every id in `taskIds` against one record, in input order, with
 * per-arm counts. Refuses the whole plan on an empty, oversized or
 * malformed id list — a cohort preview never silently drops tasks.
 */
export function planExperimentAssignments(
  record: ExperimentRecord,
  taskIds: readonly string[],
): ExperimentAssignmentPlanResult {
  if (!Array.isArray(taskIds) || taskIds.length === 0) return { ok: false, reason: 'no-task-ids' };
  if (taskIds.length > EXPERIMENT_ASSIGNMENT_BATCH_MAX) return { ok: false, reason: 'too-many-task-ids' };
  const assignments: ExperimentAssignmentPlanEntry[] = [];
  const counts = { candidate: 0, control: 0, none: 0 };
  for (let i = 0; i < taskIds.length; i++) {
    const taskId = taskIds[i]!;
    const decision = experimentArmForTask(record, taskId);
    if (!decision.ok) return { ok: false, reason: `invalid-task-id at index ${i}` };
    assignments.push({ taskId, arm: decision.arm, bucket: decision.bucket, labels: decision.labels });
    counts[decision.arm] += 1;
  }
  return {
    ok: true,
    plan: {
      schema: EXPERIMENT_ASSIGNMENT_PLAN_SCHEMA,
      experimentId: record.id,
      kind: record.kind,
      state: record.state,
      candidatePermille: authorizedCandidatePermille(record),
      total: taskIds.length,
      counts,
      recordDigest: experimentRecordDigest(record),
      assignments,
    },
  };
}

export type ExperimentAssignmentPlanRead =
  | {
      state: 'read';
      journalPath: string;
      journalState: ExperimentJournalRead['state'];
      plan: ExperimentAssignmentPlan;
    }
  | {
      state: 'refused';
      reason: string;
      journalPath: string;
      journalState: ExperimentJournalRead['state'];
    };

/**
 * Journal-resolved cohort plan: same fail-closed journal handling as
 * readExperimentAssignment, then planExperimentAssignments on the
 * record it verifies.
 */
export function readExperimentAssignmentPlan(opts: {
  journalPath: string;
  id: string;
  taskIds: readonly string[];
}): ExperimentAssignmentPlanRead {
  const journal = readExperimentJournal(opts.journalPath);
  const base = { journalPath: opts.journalPath, journalState: journal.state };
  if (journal.state !== 'read' && journal.state !== 'missing') {
    return { state: 'refused', reason: `journal-${journal.state}`, ...base };
  }
  const record = experimentStates(journal).get(opts.id);
  if (!record) return { state: 'refused', reason: 'unknown-experiment', ...base };
  const planned = planExperimentAssignments(record, opts.taskIds);
  if (!planned.ok) return { state: 'refused', reason: planned.reason, ...base };
  return { state: 'read', ...base, plan: planned.plan };
}
