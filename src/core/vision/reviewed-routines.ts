/**
 * Reviewed routines — turn a verified fleet/vision run into a reusable routine,
 * but only after an explicit human (or authorised reviewer) approval.
 *
 * Stored beside the ACE playbook as JSONL at ~/.ashlr/vision/routines.jsonl.
 *
 *   offerRoutineFromRun(run)          — candidate ONLY for succeeded + verified
 *                                       runs with zero failed steps; stored as
 *                                       status 'pending-review', never active
 *   listRoutines(filter?)             — read back (optionally by status)
 *   approveRoutine(id, reviewer)      — pending-review → approved
 *   rejectRoutine(id, reviewer, why)  — pending-review → rejected
 *   routineToPlaybookText(routine)    — bounded, sanitised one-line lesson
 *   promoteRoutineToPlaybook(id)      — approved → appended to the playbook
 *                                       (strategy section) via addDelta
 *
 * Nothing here runs a routine or grants any authority: an approved routine is
 * advisory text a planner may read. Every write is a sibling temp + rename.
 * Never throws: failures return { ok: false, reason }.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tryEnsureDir } from '../util/ensure-dir.js';
import { addDelta } from './playbook.js';

// ---------------------------------------------------------------------------
// Types & bounds
// ---------------------------------------------------------------------------

export type RoutineStatus = 'pending-review' | 'approved' | 'rejected' | 'promoted';

export interface RunStepSummary {
  readonly title: string;
  readonly ok: boolean;
}

/** A completed fleet / vision run, as reported by its runner. */
export interface CompletedRunSummary {
  readonly runId: string;
  readonly goal: string;
  readonly succeeded: boolean;
  readonly verified: boolean;
  readonly steps: readonly RunStepSummary[];
  readonly repo?: string;
  readonly finishedAt?: string;
}

export interface ReviewedRoutine {
  readonly id: string;
  readonly sourceRunId: string;
  readonly title: string;
  readonly steps: readonly string[];
  readonly repo?: string;
  readonly status: RoutineStatus;
  readonly createdAt: string;
  readonly reviewedAt?: string;
  readonly reviewer?: string;
  readonly rejectionReason?: string;
  readonly promotedAt?: string;
}

export type RoutineResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export const ROUTINE_LIMITS = Object.freeze({
  titleChars: 160,
  stepChars: 200,
  maxSteps: 20,
  reviewerChars: 80,
  reasonChars: 300,
  runIdChars: 120,
  repoChars: 120,
  playbookTextChars: 1_000,
  maxStored: 500,
});

// ---------------------------------------------------------------------------
// Sanitisation
// ---------------------------------------------------------------------------

const SECRET_LIKE = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

/** Strip control chars, redact secret-shaped tokens, collapse whitespace, clip. */
export function sanitizeRoutineText(input: unknown, maxChars: number): string {
  if (typeof input !== 'string') return '';
  const cleaned = input
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(SECRET_LIKE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

/** Why a run is not routine-worthy, or null when it is. */
export function routineIneligibility(run: CompletedRunSummary): string | null {
  if (!run || typeof run !== 'object') return 'missing run summary';
  if (run.succeeded !== true) return 'run did not succeed';
  if (run.verified !== true) return 'run was not verified';
  if (!Array.isArray(run.steps) || run.steps.length === 0) return 'run has no steps';
  if (run.steps.some((s) => !s || s.ok !== true)) return 'run has failed steps';
  if (!sanitizeRoutineText(run.runId, ROUTINE_LIMITS.runIdChars)) return 'run has no id';
  if (!sanitizeRoutineText(run.goal, ROUTINE_LIMITS.titleChars)) return 'run has no goal';
  return null;
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function visionDir(): string {
  return join(homedir(), '.ashlr', 'vision');
}

export function routinesPath(): string {
  return join(visionDir(), 'routines.jsonl');
}

const STATUSES: readonly RoutineStatus[] = ['pending-review', 'approved', 'rejected', 'promoted'];

function isRoutine(v: unknown): v is ReviewedRoutine {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.sourceRunId === 'string' && typeof r.title === 'string'
    && Array.isArray(r.steps) && r.steps.every((s) => typeof s === 'string')
    && STATUSES.includes(r.status as RoutineStatus) && typeof r.createdAt === 'string';
}

function readAll(): ReviewedRoutine[] {
  try {
    const p = routinesPath();
    if (!existsSync(p)) return [];
    const out: ReviewedRoutine[] = [];
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRoutine(parsed)) out.push(parsed);
      } catch { /* skip corrupt line */ }
    }
    return out;
  } catch {
    return [];
  }
}

function writeAll(routines: readonly ReviewedRoutine[]): boolean {
  tryEnsureDir(visionDir());
  const target = routinesPath();
  const tmp = target + '.rewrite-' + process.pid + '-' + Date.now() + '.tmp';
  try {
    const body = routines.map((r) => JSON.stringify(r)).join('\n');
    writeFileSync(tmp, body ? body + '\n' : '', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup only */ }
    return false;
  }
}

/** Bound the store: drop oldest decided rows first; pending rows are kept longest. */
function bound(routines: ReviewedRoutine[]): ReviewedRoutine[] {
  if (routines.length <= ROUTINE_LIMITS.maxStored) return routines;
  const excess = routines.length - ROUTINE_LIMITS.maxStored;
  const decided = routines.filter((r) => r.status !== 'pending-review' && r.status !== 'approved');
  const drop = new Set(decided.slice(0, excess).map((r) => r.id));
  let kept = routines.filter((r) => !drop.has(r.id));
  if (kept.length > ROUTINE_LIMITS.maxStored) kept = kept.slice(kept.length - ROUTINE_LIMITS.maxStored);
  return kept;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function routineId(runId: string, title: string, steps: readonly string[]): string {
  return 'rtn_' + createHash('sha256').update(runId + '\n' + title + '\n' + steps.join('\n')).digest('hex').slice(0, 16);
}

/**
 * Offer a candidate routine from a completed run. Returns the stored
 * pending-review routine, or { ok:false } when the run is not eligible.
 * Idempotent per run: offering the same run twice returns the existing row.
 */
export function offerRoutineFromRun(run: CompletedRunSummary, now: Date = new Date()): RoutineResult<ReviewedRoutine> {
  try {
    const why = routineIneligibility(run);
    if (why) return { ok: false, reason: why };
    const sourceRunId = sanitizeRoutineText(run.runId, ROUTINE_LIMITS.runIdChars);
    const title = sanitizeRoutineText(run.goal, ROUTINE_LIMITS.titleChars);
    const steps = run.steps.slice(0, ROUTINE_LIMITS.maxSteps)
      .map((s) => sanitizeRoutineText(s.title, ROUTINE_LIMITS.stepChars))
      .filter((s) => s.length > 0);
    if (steps.length === 0) return { ok: false, reason: 'run has no describable steps' };
    const repo = sanitizeRoutineText(run.repo, ROUTINE_LIMITS.repoChars) || undefined;
    const all = readAll();
    const existing = all.find((r) => r.sourceRunId === sourceRunId);
    if (existing) return { ok: true, value: existing };
    const routine: ReviewedRoutine = {
      id: routineId(sourceRunId, title, steps),
      sourceRunId, title, steps,
      ...(repo ? { repo } : {}),
      status: 'pending-review',
      createdAt: now.toISOString(),
    };
    if (!writeAll(bound([...all, routine]))) return { ok: false, reason: 'could not write routines store' };
    return { ok: true, value: routine };
  } catch {
    return { ok: false, reason: 'unexpected error' };
  }
}

export function listRoutines(filter: { status?: RoutineStatus } = {}): ReviewedRoutine[] {
  const all = readAll();
  return filter.status ? all.filter((r) => r.status === filter.status) : all;
}

export function getRoutine(id: string): ReviewedRoutine | undefined {
  return readAll().find((r) => r.id === id);
}

function transition(
  id: string, from: RoutineStatus, patch: (r: ReviewedRoutine) => ReviewedRoutine,
): RoutineResult<ReviewedRoutine> {
  try {
    const all = readAll();
    const idx = all.findIndex((r) => r.id === id);
    if (idx < 0) return { ok: false, reason: 'routine not found' };
    const current = all[idx]!;
    if (current.status !== from) return { ok: false, reason: 'routine is ' + current.status + ', expected ' + from };
    const next = patch(current);
    all[idx] = next;
    if (!writeAll(all)) return { ok: false, reason: 'could not write routines store' };
    return { ok: true, value: next };
  } catch {
    return { ok: false, reason: 'unexpected error' };
  }
}

/** Explicit approval. A reviewer name is required. */
export function approveRoutine(id: string, reviewer: string, now: Date = new Date()): RoutineResult<ReviewedRoutine> {
  const who = sanitizeRoutineText(reviewer, ROUTINE_LIMITS.reviewerChars);
  if (!who) return { ok: false, reason: 'reviewer is required' };
  return transition(id, 'pending-review', (r) => ({ ...r, status: 'approved', reviewer: who, reviewedAt: now.toISOString() }));
}

/** Explicit rejection. A reviewer name is required; the reason is optional. */
export function rejectRoutine(id: string, reviewer: string, reason = '', now: Date = new Date()): RoutineResult<ReviewedRoutine> {
  const who = sanitizeRoutineText(reviewer, ROUTINE_LIMITS.reviewerChars);
  if (!who) return { ok: false, reason: 'reviewer is required' };
  const why = sanitizeRoutineText(reason, ROUTINE_LIMITS.reasonChars);
  return transition(id, 'pending-review', (r) => ({
    ...r, status: 'rejected', reviewer: who, reviewedAt: now.toISOString(), ...(why ? { rejectionReason: why } : {}),
  }));
}

/** Bounded, sanitised one-line playbook lesson for a routine. */
export function routineToPlaybookText(routine: Pick<ReviewedRoutine, 'title' | 'steps' | 'repo'>): string {
  const title = sanitizeRoutineText(routine.title, ROUTINE_LIMITS.titleChars);
  const steps = routine.steps.slice(0, ROUTINE_LIMITS.maxSteps)
    .map((s) => sanitizeRoutineText(s, ROUTINE_LIMITS.stepChars)).filter(Boolean);
  const repo = sanitizeRoutineText(routine.repo, ROUTINE_LIMITS.repoChars);
  const text = 'Reviewed routine' + (repo ? ' (' + repo + ')' : '') + ': ' + title + ' — '
    + steps.map((s, i) => (i + 1) + ') ' + s).join(' ');
  return sanitizeRoutineText(text, ROUTINE_LIMITS.playbookTextChars);
}

/**
 * Convert an APPROVED routine into a playbook strategy entry. Pending,
 * rejected and already-promoted routines are refused.
 */
export function promoteRoutineToPlaybook(id: string, now: Date = new Date()): RoutineResult<{ routine: ReviewedRoutine; text: string }> {
  const routine = getRoutine(id);
  if (!routine) return { ok: false, reason: 'routine not found' };
  if (routine.status !== 'approved') return { ok: false, reason: 'routine is ' + routine.status + ', expected approved' };
  const text = routineToPlaybookText(routine);
  if (!text) return { ok: false, reason: 'routine has no text' };
  const moved = transition(id, 'approved', (r) => ({ ...r, status: 'promoted', promotedAt: now.toISOString() }));
  if (!moved.ok) return moved;
  addDelta('strategy', text);
  return { ok: true, value: { routine: moved.value, text } };
}
