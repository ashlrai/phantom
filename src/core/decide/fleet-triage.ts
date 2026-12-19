/**
 * decide/fleet-triage.ts — bounded fleet triage questions, answered fast.
 *
 *   decideJobDone(job)            → 'done' | 'failed' | 'running' | 'unknown'
 *   decideLaneStall(lane)         → 'healthy' | 'idle' | 'stalled' | 'guardrail-stall'
 *   decidePrSuperseded(pr)        → 'superseded' | 'current' | 'unknown'
 *
 * Each question has a pure, offline heuristic that is the answer whenever Jev
 * is off, out of budget, unsure or wrong-shaped. Jev may only move an answer
 * toward the CAUTIOUS side (escalate-only), never away from it:
 *
 *   - job done:   Jev can say "still running / unknown", never declare a job
 *                 done or failed that the evidence does not.
 *   - lane stall: Jev can flag a stall (or a guardrail stall), never clear one
 *                 the evidence shows.
 *   - superseded: Jev can say "keep it", never mark a PR superseded on its own.
 *
 * These ADVISE triage (what to look at, which lane to take over — the Dec 17
 * "keep Phantom moving when a worker stalls on guardrails" directive). They
 * are not a safety gate and not a hard dependency: closing a PR, taking over
 * a lane or retrying a job still goes through that action's own authority,
 * KILL and confirmation gates.
 */
import type { TypeSafeChoiceQuestion } from '../classify/typesafe-client.js';
import { decide, readChoiceAnswer } from './decide.js';
import type { Decision, DecisionCallOptions } from './types.js';

export const JOB_DONE_STATES = ['done', 'failed', 'running', 'unknown'] as const;
export type JobDoneState = (typeof JOB_DONE_STATES)[number];
export const LANE_STALL_STATES = ['healthy', 'idle', 'stalled', 'guardrail-stall'] as const;
export type LaneStallState = (typeof LANE_STALL_STATES)[number];
export const PR_SUPERSEDED_STATES = ['superseded', 'current', 'unknown'] as const;
export type PrSupersededState = (typeof PR_SUPERSEDED_STATES)[number];

export type FleetTriageOptions = DecisionCallOptions;

const MAX_TEXT = 2000;
const clip = (s: string | null | undefined): string => (typeof s === 'string' ? s.slice(-MAX_TEXT) : '');
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

// ---------------------------------------------------------------------------
// Job done
// ---------------------------------------------------------------------------

export interface JobEvidence {
  /** Ledger / worker status word (finish, merged, failed, running, ...). */
  readonly status?: string | null;
  readonly exitCode?: number | null;
  /** PR state when the job published one. */
  readonly prState?: string | null;
  readonly finishedAt?: string | null;
  /** The worker's last output (tail). */
  readonly lastOutput?: string | null;
}

const DONE_STATUS = /^(done|finish(ed)?|complete(d)?|merged|published|success(ful)?|succeeded)$/i;
const FAIL_STATUS = /^(fail(ed|ure)?|error(ed)?|crash(ed)?|timed?[-_ ]?out|cancel(l)?ed|aborted|killed)$/i;
const RUN_STATUS = /^(running|launch(ed)?|queued|claimed|in[-_ ]progress|started|working|pending)$/i;

/** Pure, offline, never throws. */
export function jobDoneHeuristic(job: JobEvidence): JobDoneState {
  const pr = (job.prState ?? '').trim().toUpperCase();
  if (pr === 'MERGED') return 'done';
  const status = (job.status ?? '').trim();
  if (FAIL_STATUS.test(status) || (finite(job.exitCode) && job.exitCode !== 0)) return 'failed';
  if (DONE_STATUS.test(status)) return 'done';
  if (finite(job.exitCode) && job.exitCode === 0 && job.finishedAt) return 'done';
  if (RUN_STATUS.test(status)) return 'running';
  return 'unknown';
}

/** Higher = more cautious. Jev may only return a rank >= the fallback's. */
export const JOB_DONE_CAUTION: Readonly<Record<JobDoneState, number>> = { done: 0, failed: 1, running: 2, unknown: 3 };

// ---------------------------------------------------------------------------
// Lane stall (incl. guardrail stalls)
// ---------------------------------------------------------------------------

export interface LaneEvidence {
  /** When the lane last showed progress (output, commit, tool call). ISO. */
  readonly lastProgressAt?: string | null;
  /** True while the lane holds a running job. */
  readonly busy: boolean;
  /** The lane's last output (tail), checked for guardrail refusals. */
  readonly lastOutput?: string | null;
  /** Quiet time after which a busy lane counts as stalled. Default 15 min. */
  readonly stallAfterMs?: number;
}

export const DEFAULT_STALL_AFTER_MS = 15 * 60_000;

/**
 * Text a coding agent prints when a guardrail, sandbox, policy or approval
 * prompt is holding it — the stall Masbot should push through or take over.
 */
export const GUARDRAIL_STALL = new RegExp([
  /\b(?:waiting|awaiting) (?:for )?(?:user |human |your )?(?:approval|confirmation|input|permission)\b/.source,
  /\brequires? (?:user |human |your )?(?:approval|confirmation)\b/.source,
  /\b(?:approve|allow) (?:this|the) (?:command|action|tool call)\b/.source,
  /\b(?:blocked|denied|refused|rejected) by (?:the )?(?:guardrails?|policy|sandbox|safety (?:check|filter)|auto-?review|permissions?)\b/.source,
  /\b(?:sandbox|permission|policy) (?:denied|violation|blocked)\b/.source,
  /\bI (?:can(?:no|')t|cannot|won't|will not) (?:help with|assist with|do|continue with|proceed with) (?:that|this)\b/.source,
  /\bguardrail\b/.source,
  /\bDo you want to (?:proceed|continue|allow)\b/.source,
  /\(y\/n\)\s*$/.source,
].join('|'), 'i');

/** Pure, offline, never throws. */
export function laneStallHeuristic(lane: LaneEvidence, now: number = Date.now()): LaneStallState {
  const output = clip(lane.lastOutput);
  if (lane.busy && GUARDRAIL_STALL.test(output)) return 'guardrail-stall';
  if (!lane.busy) return 'idle';
  const last = lane.lastProgressAt ? Date.parse(lane.lastProgressAt) : NaN;
  const after = finite(lane.stallAfterMs) && lane.stallAfterMs > 0 ? lane.stallAfterMs : DEFAULT_STALL_AFTER_MS;
  if (!Number.isFinite(last)) return 'stalled';
  return now - last >= after ? 'stalled' : 'healthy';
}

/** Higher = more attention. Jev can only raise attention. */
export const LANE_STALL_CAUTION: Readonly<Record<LaneStallState, number>> = { idle: 0, healthy: 1, stalled: 2, 'guardrail-stall': 3 };

// ---------------------------------------------------------------------------
// PR superseded
// ---------------------------------------------------------------------------

export interface PrEvidence {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly state?: string | null;
  readonly files: readonly string[];
  readonly createdAt?: string | null;
}

export interface PrSupersedeContext {
  /** Other PRs in the same repository (open or merged). */
  readonly others: readonly (PrEvidence & { readonly mergedAt?: string | null })[];
}

const supersedesRef = (text: string, n: number): boolean =>
  new RegExp('\\b(?:supersedes?|replaces?|obsoletes?)\\s+#' + n + '\\b', 'i').test(text);

/** Pure, offline, never throws. */
export function prSupersededHeuristic(pr: PrEvidence, context: PrSupersedeContext): PrSupersededState {
  if ((pr.state ?? '').toUpperCase() === 'MERGED') return 'current';
  const mine = new Set(pr.files);
  const created = pr.createdAt ? Date.parse(pr.createdAt) : NaN;
  for (const other of context.others) {
    if (other.number === pr.number) continue;
    const merged = (other.state ?? '').toUpperCase() === 'MERGED' || !!other.mergedAt;
    if (!merged) continue;
    if (supersedesRef(other.title + '\n' + clip(other.body), pr.number)) return 'superseded';
    const mergedAt = other.mergedAt ? Date.parse(other.mergedAt) : NaN;
    const newer = Number.isFinite(created) && Number.isFinite(mergedAt) && mergedAt > created;
    if (newer && mine.size > 0 && pr.files.every(f => other.files.includes(f))) return 'superseded';
  }
  return mine.size === 0 ? 'unknown' : 'current';
}

/** Higher = keeps the PR. Jev can only argue for keeping it. */
export const PR_SUPERSEDED_CAUTION: Readonly<Record<PrSupersededState, number>> = { superseded: 0, unknown: 1, current: 2 };

// ---------------------------------------------------------------------------
// Jev wrappers (never throw; fallback is always the heuristic)
// ---------------------------------------------------------------------------

function question(instructions: string, criteria: Record<string, string>): TypeSafeChoiceQuestion {
  return { type: 'choice', instructions, criteria };
}

function ask<S extends string>(
  name: string, state: string, labels: readonly S[], q: TypeSafeChoiceQuestion, fallback: S,
  caution: Readonly<Record<S, number>>, opts: FleetTriageOptions,
): Promise<Decision<S>> {
  return decide<S>('fleet-triage', name + '\n' + state, { verdict: q }, {
    ...opts,
    fallback,
    cacheSalt: name,
    escalateOnly: (value) => caution[value] ?? Number.NEGATIVE_INFINITY,
    interpret: (answers) => {
      const a = readChoiceAnswer(answers, 'verdict', labels);
      return a ? { value: a.choice, confidence: a.confidence, label: a.choice } : undefined;
    },
  });
}

export function decideJobDone(job: JobEvidence, opts: FleetTriageOptions = {}): Promise<Decision<JobDoneState>> {
  const state = ['status: ' + (job.status ?? ''), 'exit: ' + (job.exitCode ?? ''), 'pr: ' + (job.prState ?? ''), 'output tail:', clip(job.lastOutput)].join('\n');
  return ask('is-job-done', state, JOB_DONE_STATES, question('Is this fleet job finished, failed, or still running?', {
    done: 'The job finished its work successfully.',
    failed: 'The job ended with an error or was cancelled.',
    running: 'The job is still working.',
    unknown: 'The evidence does not say.',
  }), jobDoneHeuristic(job), JOB_DONE_CAUTION, opts);
}

export function decideLaneStall(lane: LaneEvidence, opts: FleetTriageOptions & { now?: number } = {}): Promise<Decision<LaneStallState>> {
  const { now, ...rest } = opts;
  const state = ['busy: ' + lane.busy, 'last progress: ' + (lane.lastProgressAt ?? ''), 'output tail:', clip(lane.lastOutput)].join('\n');
  return ask('is-lane-stalled', state, LANE_STALL_STATES, question('Is this coding-agent lane making progress, idle, stalled, or stuck on a guardrail/approval prompt?', {
    healthy: 'Busy and making progress.',
    idle: 'Not running any job.',
    stalled: 'Busy but making no progress.',
    'guardrail-stall': 'Held by a guardrail, sandbox, policy refusal or approval prompt.',
  }), laneStallHeuristic(lane, now), LANE_STALL_CAUTION, rest);
}

export function decidePrSuperseded(pr: PrEvidence, context: PrSupersedeContext, opts: FleetTriageOptions = {}): Promise<Decision<PrSupersededState>> {
  const state = ['#' + pr.number + ' ' + pr.title, 'files: ' + pr.files.slice(0, 50).join(', '),
    ...context.others.slice(0, 20).map(o => '#' + o.number + ' [' + (o.state ?? '') + '] ' + o.title + ' files: ' + o.files.slice(0, 20).join(', '))].join('\n');
  return ask('is-pr-superseded', state, PR_SUPERSEDED_STATES, question('Has a newer change already landed everything this pull request does?', {
    superseded: 'A newer merged change already covers this pull request.',
    current: 'This pull request still carries work not on the base branch.',
    unknown: 'The evidence does not say.',
  }), prSupersededHeuristic(pr, context), PR_SUPERSEDED_CAUTION, opts);
}
