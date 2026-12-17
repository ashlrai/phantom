import { parseLedgerTs } from '../metrics/loop.js';
import { ledgerEventName } from './empty-cause.js';
import { prKeyOf } from './eval-report.js';
import { gitOperationReceiptKey, isNodePoolLedgerRow, ledgerEventTs, ledgerJobId } from './jobs-ledger-dialect.js';

const jobPhases = [
  ['queue_wait', 'queued', 'launch', 'Measure admission delays and remove the largest queue bottleneck.'],
  ['checkout', 'launch', 'checkout_complete', 'Profile checkout and reuse safe local worktree preparation.'],
  ['model', 'checkout_complete', 'finish', 'Profile model execution and reduce repeated context and tool work.'],
  ['worker', 'launch', 'finish', 'Profile the full worker slot; checkout and model refine it when their boundaries exist.'],
  ['publish_wait', 'finish', 'publish', 'Profile post-finish publish delay and unblock the publisher.'],
  ['check_wait', 'publish', 'ci_start', 'Profile post-publish check admission delay and unblock the CI queue.'],
  ['ci', 'ci_start', 'ci_complete', 'Profile CI critical path and eliminate duplicate work.'],
  ['merge', 'ci_complete', 'merged', 'Profile post-CI merge delays and unblock the merge queue.'],
] as const;

type Events = Map<string, { times: Set<number>; prsByTime: Map<number, Set<string>> }>;
const prBoundaries = new Set(['publish', 'ci_start', 'ci_complete', 'merged']);
const prEvidenceEvents = [...prBoundaries, 'closed'];

/**
 * Canonical boundary name for one ledger row, or undefined when the row is
 * not lifecycle evidence. Terminal PR state outranks the event name: the
 * outcomes reconciler copies the publish row and only swaps the outcome, so
 * `{event:'publish', outcome:'MERGED'}` is merge evidence, never a second
 * publish — and an eventless `{outcome:'MERGED'}` row still counts. `CLOSED`
 * gets its own bucket for the same reason: a closed-PR reconciler row must
 * not read as a second publish. Event dialects fold to the boundary they
 * record: dispatchd writes `enqueue` (the queue-arrival stamp every other
 * ledger reader honors), `published` is the publish spelling visit-sync and
 * dispatchd already normalize, and `PUBLISHED` outcome/status rows are the
 * publish claim the reconciler consumes.
 */
function boundaryEvent(row: Record<string, unknown>): string | undefined {
  const states = [row.outcome, row.state, row.status, row.phase, row.result, row.conclusion]
    .map(value => typeof value === 'string' ? value.trim().toUpperCase() : '');
  const terminal = states.find(state => state === 'MERGED' || state === 'CLOSED');
  if (terminal !== undefined) return terminal.toLowerCase();
  if (states.includes('PUBLISHED')) return 'publish';
  const raw = ledgerEventName(row);
  if (raw === 'enqueue' || raw === 'enqueued') return 'queued';
  return raw ?? undefined;
}

/** Publish-shaped and reconciler rows are not explicit merge events. */
function terminalCopy(row: Record<string, unknown>): boolean {
  return ledgerEventName(row) === 'publish' || row.source === 'metrics-outcomes-reconciler';
}

const MERGE_TIME_KEYS = ['mergedAt', 'pr_merged_at', 'merged_at'] as const;

/**
 * Timestamp for one boundary. Merge receipts use `mergedAt`, `pr_merged_at`,
 * or `merged_at` only, so a status, publish, or reconciler row cannot borrow
 * its observation time. An explicit `merged` event may use its own receipt
 * timestamp. A copied publish or reconciler close still requires `closedAt`.
 */
function boundaryTs(row: Record<string, unknown>, event: string): number | null {
  if (event === 'merged') {
    for (const key of MERGE_TIME_KEYS) {
      const at = parseLedgerTs(row[key]);
      if (at !== null) return at;
    }
    if (ledgerEventName(row) === 'merged' && !terminalCopy(row)) return ledgerEventTs(row, 'MERGED');
    return null;
  }
  if (event === 'closed' && terminalCopy(row)) return parseLedgerTs(row.closedAt);
  return ledgerEventTs(row, event.toUpperCase());
}

/** Record PR identity on a boundary without adding a timestamp. */
function notePr(events: Events, event: string, at: number, row: Record<string, unknown>): void {
  if (!prEvidenceEvents.includes(event)) return;
  let boundary = events.get(event);
  for (const url of [row.url, row.prUrl, row.pr_url, row.pr, row.html_url]) {
    const pr = prKeyOf(url);
    if (!pr) continue;
    boundary ??= { times: new Set<number>(), prsByTime: new Map<number, Set<string>>() };
    const prs = boundary.prsByTime.get(at) ?? new Set<string>();
    prs.add(pr.key);
    boundary.prsByTime.set(at, prs);
    events.set(event, boundary);
  }
}

const gitOperations = ['index.lock', 'worktree_add', 'worktree_remove', 'fetch', 'push'] as const;
type GitOperation = typeof gitOperations[number];
type Observation = { machine: string; lane: string; repo: string | null; operation: GitOperation; start: number; end: number;
  elapsed: number | null; failed: number | null; retries: number | null; timedOut: boolean | null };

function gitObservation(row: Record<string, unknown>): Observation | null {
  const operation = gitOperations.find(op => op === row.operation);
  const { machine, lane, elapsed_ms, failed, retries, repo, timed_out } = row;
  if (!operation || typeof machine !== 'string' || !machine || typeof lane !== 'string' || !lane) return null;
  const elapsed = typeof elapsed_ms === 'number' && Number.isSafeInteger(elapsed_ms) && elapsed_ms >= 0 ? elapsed_ms : null;
  const end = ledgerEventTs(row, null) ?? NaN;
  return { machine, lane, repo: typeof repo === 'string' && repo ? repo : null, operation, start: elapsed === null ? NaN : end - elapsed, end, elapsed,
    failed: typeof failed === 'boolean' ? Number(failed) : null,
    retries: typeof retries === 'number' && Number.isSafeInteger(retries) && retries >= 0 ? retries : null,
    timedOut: typeof timed_out === 'boolean' ? timed_out : null };
}

function p90(samples: number[]) {
  return samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.9) - 1] ?? null;
}

function sum(samples: (number | null)[]) {
  const known = samples.filter(n => n !== null);
  return { samples: known.length || null, total: known.length ? known.reduce((a, b) => a + b, 0) : null };
}

/** A fetch at or above this many milliseconds counts as slow. */
export const SLOW_FETCH_MS = 5000;

/**
 * Per-repository fetch and index.lock diagnostics. Rows with no `repo` fold
 * into one `repo: null` entry; unknown timings stay null, never zero. An
 * index.lock failure is concurrent when, on the same machine and repository,
 * another lane's timed operation spans its timestamp or another lane failed
 * at the very same instant.
 */
function summarizeRepositories(rows: Observation[]) {
  const groups = new Map<string, Observation[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.machine, row.repo]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const byRepo = new Map<string | null, {
    fetch: number[];
    fetches: number;
    failures: number;
    concurrent: number;
    fetchTimeouts: number;
    timedFetchTimeouts: number;
    slowOperations: number;
  }>();
  for (const group of groups.values()) {
    const entry = byRepo.get(group[0]!.repo) ?? {
      fetch: [], fetches: 0, failures: 0, concurrent: 0, fetchTimeouts: 0, timedFetchTimeouts: 0, slowOperations: 0,
    };
    for (const row of group) {
      if (row.elapsed !== null && row.elapsed >= SLOW_FETCH_MS) entry.slowOperations++;
      if (row.operation === 'fetch') {
        entry.fetches++;
        if (row.elapsed !== null) entry.fetch.push(row.elapsed);
        if (row.timedOut === true) entry.fetchTimeouts++;
        if (row.timedOut === true && row.retries !== null && row.retries > 0) entry.timedFetchTimeouts += row.retries;
      }
      if (row.operation !== 'index.lock' || row.failed !== 1) continue;
      entry.failures++;
      if (group.some(other => other !== row && other.lane !== row.lane && Number.isFinite(row.end) && (
        (Number.isFinite(other.start) && other.start <= row.end && row.end <= other.end)
        || (other.operation === 'index.lock' && other.failed === 1 && other.end === row.end)))) entry.concurrent++;
    }
    byRepo.set(group[0]!.repo, entry);
  }
  return [...byRepo].sort(([a], [b]) => (a ?? '\uffff').localeCompare(b ?? '\uffff')).map(([repo, e]) => ({
    repo,
    fetches: e.fetches,
    timed_fetches: e.fetch.length || null,
    slow_fetches: e.fetch.length ? e.fetch.filter(ms => ms >= SLOW_FETCH_MS).length : null,
    repeated_fetch_timeouts: e.timedFetchTimeouts,
    fetch_timeout_events: e.fetchTimeouts,
    slow_operations: e.slowOperations,
    fetch_total_ms: e.fetch.length ? e.fetch.reduce((a, b) => a + b, 0) : null,
    fetch_p90_ms: p90([...e.fetch]),
    fetch_max_ms: e.fetch.length ? Math.max(...e.fetch) : null,
    index_lock_failures: e.failures,
    concurrent_index_lock_failures: e.failures ? e.concurrent : null,
  }));
}

function summarizeGit(rows: Observation[]) {
  const machines = new Map<string, Observation[]>();
  for (const row of rows) {
    const group = machines.get(row.machine) ?? [];
    group.push(row);
    machines.set(row.machine, group);
  }
  return [...machines].map(([machine, group]) => {
    const concurrent = new Set<Observation>();
    const intervals = group.filter(row => Number.isFinite(row.start) && row.end > row.start).sort((a, b) => a.start - b.start);
    // Earlier starts overlap if the latest end in another lane is still ahead.
    let latest: Observation | undefined, other: Observation | undefined;
    for (const row of intervals) {
      const candidate = latest?.lane === row.lane ? other : latest;
      if (candidate && candidate.end > row.start) concurrent.add(row);
      if (!latest || row.end > latest.end) {
        if (latest?.lane !== row.lane) other = latest;
        latest = row;
      } else if (row.lane !== latest.lane && (!other || row.end > other.end)) other = row;
    }
    // Later starts overlap if the nearest start in another lane is before the end.
    let next: Observation | undefined, nextOther: Observation | undefined;
    for (const row of intervals.reverse()) {
      if (next?.lane !== row.lane) nextOther = next;
      if (nextOther && nextOther.start < row.end) concurrent.add(row);
      next = row;
    }
    return { machine, lanes: [...new Set(group.map(row => row.lane))].sort().map(lane => ({
      lane, operations: gitOperations.map(operation => {
        const samples = group.filter(row => row.lane === lane && row.operation === operation);
        const elapsed = samples.flatMap(row => row.elapsed === null ? [] : [row.elapsed]);
        return { operation, timed_samples: elapsed.length || null, p90_ms: p90(elapsed),
          ...(operation === 'index.lock' ? { failures: sum(samples.map(row => row.failed)) } : {}),
          ...(operation === 'fetch' ? {
            retries: sum(samples.map(row => row.retries)),
            concurrent_retries: sum(samples.filter(row => concurrent.has(row)).map(row => row.retries)),
            timed_out: sum(samples.map(row => row.timedOut === null ? null : Number(row.timedOut))),
            repeated_timeouts: sum(samples.map(row => row.timedOut === true && row.retries !== null && row.retries > 0 ? row.retries : null)),
            slow_operations: sum(samples.map(row => row.elapsed !== null && row.elapsed >= SLOW_FETCH_MS ? 1 : null)),
          } : operation === 'push' ? {
            retries: sum(samples.map(row => row.retries)),
            concurrent_retries: sum(samples.filter(row => concurrent.has(row)).map(row => row.retries)),
          } : {}),
        };
      }),
    })) };
  });
}

export const MERGE_QUEUE_TIMING_STAGE_KEYS = ['check_wait', 'ci', 'merge', 'queue_to_merge'] as const;
export type MergeQueueTimingStageKey = typeof MERGE_QUEUE_TIMING_STAGE_KEYS[number];
export type MergeQueueTimingStageState = 'measured' | 'partially_unavailable' | 'unavailable';
export const MERGE_QUEUE_TIMING_UNAVAILABLE_REASONS = [
  'jobs_ledger_unreadable',
  'no_attempts',
  'missing_start_boundary',
  'missing_end_boundary',
  'ambiguous_start_boundary',
  'ambiguous_end_boundary',
  'invalid_start_time',
  'invalid_end_time',
  'reversed_boundaries',
  'cross_pr_evidence',
  'overlapping_attempt',
] as const;
export type MergeQueueTimingUnavailableReason = typeof MERGE_QUEUE_TIMING_UNAVAILABLE_REASONS[number];

const MERGE_QUEUE_STAGE_INFO = [
  { key: 'check_wait', start: 'publish', end: 'ci_start', label: 'Waiting for checks' },
  { key: 'ci', start: 'ci_start', end: 'ci_complete', label: 'Running checks' },
  { key: 'merge', start: 'ci_complete', end: 'merged', label: 'Waiting to merge' },
  { key: 'queue_to_merge', start: 'publish', end: 'merged', label: 'Queue to merge' },
] as const satisfies readonly { key: MergeQueueTimingStageKey; start: string; end: string; label: string }[];

type MergeQueueTimingSummaryReason = 'jobs_ledger_unreadable' | 'no_attempts' | 'some_attempts_unavailable' | null;

export interface MergeQueueTimingStageSummary {
  key: MergeQueueTimingStageKey;
  label: string;
  start_event: string;
  end_event: string;
  state: MergeQueueTimingStageState;
  total_seconds: number | null;
  measured_jobs: number;
  unavailable_jobs: number | null;
  unavailable_reasons: Partial<Record<MergeQueueTimingUnavailableReason, number>>;
}

export interface MergeQueueTimingAttemptStage {
  key: MergeQueueTimingStageKey;
  label: string;
  start_event: string;
  end_event: string;
  state: 'measured' | 'unavailable';
  seconds: number | null;
  unavailable_reason: Exclude<MergeQueueTimingUnavailableReason, 'jobs_ledger_unreadable' | 'no_attempts'> | null;
}

export interface MergeQueueTimingAttempt {
  job: string;
  stages: MergeQueueTimingAttemptStage[];
}

export interface MergeQueueTimingSummary {
  state: MergeQueueTimingStageState;
  unavailable_reason: MergeQueueTimingSummaryReason;
  jobs: number | null;
  stages: MergeQueueTimingStageSummary[];
  attempts: MergeQueueTimingAttempt[] | null;
}

type PhaseMeasure =
  | { state: 'measured'; seconds: number }
  | { state: 'unavailable'; reason: Exclude<MergeQueueTimingUnavailableReason, 'jobs_ledger_unreadable' | 'no_attempts'> };

type CollectedEvidence = {
  jobs: Map<string, Events>;
  git: Observation[];
  recovery: Map<string, Set<number>>;
  checkout: number[];
  recoverySamples: number[];
  ignored: number;
};

function measurePhase(events: Events, start: string, end: string): PhaseMeasure {
  const a = events.get(start), b = events.get(end);
  if (a === undefined || a.times.size === 0) return { state: 'unavailable', reason: 'missing_start_boundary' };
  if (b === undefined || b.times.size === 0) return { state: 'unavailable', reason: 'missing_end_boundary' };
  if (a.times.size > 1) return { state: 'unavailable', reason: 'ambiguous_start_boundary' };
  if (b.times.size > 1) return { state: 'unavailable', reason: 'ambiguous_end_boundary' };
  const [from] = a.times, [to] = b.times;
  if (from === undefined || !Number.isFinite(from)) return { state: 'unavailable', reason: 'invalid_start_time' };
  if (to === undefined || !Number.isFinite(to)) return { state: 'unavailable', reason: 'invalid_end_time' };
  if (to < from) return { state: 'unavailable', reason: 'reversed_boundaries' };
  const prs = new Set([...(a.prsByTime.get(from) ?? []), ...(b.prsByTime.get(to) ?? [])]);
  if (prBoundaries.has(start) && prBoundaries.has(end)) {
    for (const event of prEvidenceEvents) {
      if (event === start || event === end) continue;
      for (const [at, claims] of events.get(event)?.prsByTime ?? []) {
        // An undated PR receipt could belong to this span.
        if (Number.isFinite(at) && (at < from || at > to)) continue;
        for (const claim of claims) prs.add(claim);
      }
    }
  }
  if (prs.size > 1) return { state: 'unavailable', reason: 'cross_pr_evidence' };
  // With tied timestamps, only a launch boundary itself proves which attempt started the phase.
  // An undated launch could fall anywhere.
  if (end !== 'launch' && [...(events.get('launch')?.times ?? [])].some(at =>
    !Number.isFinite(at) || (at <= to && (at > from || (at === from && start !== 'launch'))))) return { state: 'unavailable', reason: 'overlapping_attempt' };
  // A member claim may start another attempt, but does not prove execution.
  if ([...(events.get('batch_claim')?.times ?? [])].some(at => !Number.isFinite(at) || (from <= at && at <= to))) {
    return { state: 'unavailable', reason: 'overlapping_attempt' };
  }
  // Queue wait includes admission retries. For other phases a tied claim
  // is ambiguous unless the phase starts at its own recorded launch.
  if (start !== 'queued' && [...(events.get('claim')?.times ?? [])].some(at =>
    !Number.isFinite(at) || (at <= to && (at > from || (at === from && start !== 'launch'))))) return { state: 'unavailable', reason: 'overlapping_attempt' };
  return { state: 'measured', seconds: (to - from) / 1000 };
}

function collectJobLatencyEvidence(text: string | null, phases: readonly (readonly [string, string, string, string])[]): CollectedEvidence {
  const jobs = new Map<string, Events>();
  const git: Observation[] = [], recovery = new Map<string, Set<number>>();
  const seenGitReceipts = new Set<string>();
  const checkout: number[] = [], recoverySamples: number[] = [];
  let ignored = 0;
  for (const line of (text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      row = value as Record<string, unknown>;
    } catch { ignored++; continue; }
    // Admission retirements record a verdict without an execution attempt.
    if (isNodePoolLedgerRow(row) || row.launched === false) continue;
    const id = ledgerJobId(row);
    const event = boundaryEvent(row);
    if (event === 'git_operation') {
      if (phases === jobPhases) {
        const observation = gitObservation(row);
        if (!observation) {
          ignored++;
          continue;
        }
        // Distinct receipts can share a timestamp when operations finish together.
        if (Number.isFinite(observation.end)) {
          const receipt = gitOperationReceiptKey(row, line);
          if (seenGitReceipts.has(receipt)) continue;
          seenGitReceipts.add(receipt);
        }
        git.push(observation);
      }
      continue;
    }
    // Batch members carry their own evidence. The session is a shared worker.
    if (id?.startsWith('RQ-BATCH-')) continue;
    if (id === null || event === undefined) { ignored++; continue; }
    const at = boundaryTs(row, event);
    const events: Events = jobs.get(id) ?? new Map();
    jobs.set(id, events);
    // A status receipt without a merge time proves the job exists but supplies
    // no boundary, so a later row can still measure the merge. Its PR identity
    // stays undated evidence and can still withhold another span.
    if (event === 'merged' && at === null && (ledgerEventName(row) !== 'merged' || terminalCopy(row))) {
      ignored++;
      notePr(events, event, Number.NaN, row);
      continue;
    }
    const stamp = at ?? Number.NaN;
    const boundary = events.get(event) ?? { times: new Set<number>(), prsByTime: new Map<number, Set<string>>() };
    if (!Number.isFinite(stamp)) ignored++;
    boundary.times.add(stamp);
    events.set(event, boundary);
    notePr(events, event, stamp, row);
    if (phases === jobPhases && event === 'checkout_complete' && typeof row.manual_checkout_recovery === 'boolean') {
      const values = recovery.get(id) ?? new Set<number>();
      values.add(Number(row.manual_checkout_recovery));
      recovery.set(id, values);
    }
  }
  if (phases === jobPhases) {
    for (const [id, events] of jobs) {
      const measured = measurePhase(events, 'launch', 'checkout_complete');
      if (measured.state === 'measured') {
        checkout.push(measured.seconds * 1000);
        const values = recovery.get(id);
        if (values?.size === 1) recoverySamples.push(...values);
      }
    }
  }
  return { jobs, git, recovery, checkout, recoverySamples, ignored };
}

function buildLatencyResults(text: string | null, phases: readonly (readonly [string, string, string, string])[], jobs: Map<string, Events>) {
  return phases.map(([phase, start, end, fix]) => {
    const samples: number[] = [];
    for (const events of jobs.values()) {
      const measured = measurePhase(events, start, end);
      if (measured.state === 'measured') samples.push(measured.seconds);
    }
    return { phase, measured_jobs: samples.length, missing_jobs: text === null ? null : jobs.size - samples.length,
      total_seconds: samples.length ? samples.reduce((a, b) => a + b, 0) : null, fix_line: fix };
  });
}

function stateOfStage(measuredJobs: number, totalJobs: number | null): MergeQueueTimingStageState {
  if (totalJobs === null || totalJobs === 0) return 'unavailable';
  if (measuredJobs === totalJobs) return 'measured';
  return measuredJobs > 0 ? 'partially_unavailable' : 'unavailable';
}

function summarizeMergeQueueTiming(text: string | null, jobs: Map<string, Events>): MergeQueueTimingSummary {
  if (text === null) {
    return {
      state: 'unavailable',
      unavailable_reason: 'jobs_ledger_unreadable',
      jobs: null,
      stages: MERGE_QUEUE_STAGE_INFO.map(stage => ({
        key: stage.key,
        label: stage.label,
        start_event: stage.start,
        end_event: stage.end,
        state: 'unavailable',
        total_seconds: null,
        measured_jobs: 0,
        unavailable_jobs: null,
        unavailable_reasons: { jobs_ledger_unreadable: 1 },
      })),
      attempts: null,
    };
  }

  if (jobs.size === 0) {
    return {
      state: 'unavailable',
      unavailable_reason: 'no_attempts',
      jobs: 0,
      stages: MERGE_QUEUE_STAGE_INFO.map(stage => ({
        key: stage.key,
        label: stage.label,
        start_event: stage.start,
        end_event: stage.end,
        state: 'unavailable',
        total_seconds: null,
        measured_jobs: 0,
        unavailable_jobs: 0,
        unavailable_reasons: { no_attempts: 1 },
      })),
      attempts: [],
    };
  }

  const attempts = [...jobs.entries()].map(([job, events]) => ({
    job,
    stages: MERGE_QUEUE_STAGE_INFO.map(stage => {
      const measured = measurePhase(events, stage.start, stage.end);
      return measured.state === 'measured'
        ? {
            key: stage.key,
            label: stage.label,
            start_event: stage.start,
            end_event: stage.end,
            state: 'measured' as const,
            seconds: measured.seconds,
            unavailable_reason: null,
          }
        : {
            key: stage.key,
            label: stage.label,
            start_event: stage.start,
            end_event: stage.end,
            state: 'unavailable' as const,
            seconds: null,
            unavailable_reason: measured.reason,
          };
    }),
  }));

  const stages = MERGE_QUEUE_STAGE_INFO.map(stage => {
    const stageAttempts = attempts.map(attempt => attempt.stages.find(item => item.key === stage.key)!);
    const measured = stageAttempts.filter(item => item.state === 'measured');
    const reasons: Partial<Record<MergeQueueTimingUnavailableReason, number>> = {};
    for (const item of stageAttempts) {
      if (item.unavailable_reason !== null) reasons[item.unavailable_reason] = (reasons[item.unavailable_reason] ?? 0) + 1;
    }
    return {
      key: stage.key,
      label: stage.label,
      start_event: stage.start,
      end_event: stage.end,
      state: stateOfStage(measured.length, jobs.size),
      total_seconds: measured.length ? measured.reduce((sum, item) => sum + item.seconds, 0) : null,
      measured_jobs: measured.length,
      unavailable_jobs: jobs.size - measured.length,
      unavailable_reasons: reasons,
    } satisfies MergeQueueTimingStageSummary;
  });

  const overallState = stages.every(stage => stage.state === 'measured') ? 'measured'
    : stages.some(stage => stage.state === 'measured' || stage.state === 'partially_unavailable') ? 'partially_unavailable'
      : 'unavailable';
  return {
    state: overallState,
    unavailable_reason: stages.some(stage => stage.state !== 'measured') ? 'some_attempts_unavailable' : null,
    jobs: jobs.size,
    stages,
    attempts,
  };
}

function buildJobLatencyReport(
  text: string | null,
  phases: readonly (readonly [string, string, string, string])[],
  evidence: CollectedEvidence,
) {
  const results = buildLatencyResults(text, phases, evidence.jobs);
  const recoveries = sum(evidence.recoverySamples);
  return { schema: 'fleet.job-latency.v1' as const, known: text !== null, jobs: text === null ? null : evidence.jobs.size, ignored_events: text === null ? null : evidence.ignored, phases: results,
    ...(phases === jobPhases ? { git_contention: { checkout_p90_ms: p90(evidence.checkout), checkout_measured_jobs: evidence.checkout.length || null,
      recovery_measured_jobs: recoveries.samples,
      manual_recoveries_per_100_observed_jobs: recoveries.total === null ? null : 100 * recoveries.total / evidence.recoverySamples.length,
      slow_fetch_ms: SLOW_FETCH_MS, repositories: evidence.git.length ? summarizeRepositories(evidence.git) : null,
      machines: evidence.git.length ? summarizeGit(evidence.git) : null } } : {}),
    top_wastes: results.filter(r => r.total_seconds !== null).sort((a, b) => b.total_seconds! - a.total_seconds!) };
}

/** Pair unique, ordered boundaries within a recorded dispatch attempt when launch evidence exists. */
export function jobLatency(text: string | null, phases: readonly (readonly [string, string, string, string])[] = jobPhases) {
  return buildJobLatencyReport(text, phases, collectJobLatencyEvidence(text, phases));
}

/** Existing job boundaries; absent queue admission observations cannot be inferred. */
const mergePhases = [
  ['check_wait', 'publish', 'ci_start', 'Waiting for checks'],
  ['ci', 'ci_start', 'ci_complete', 'Running checks'],
  ['merge', 'ci_complete', 'merged', 'Waiting to merge'],
  ['open_to_merge', 'publish', 'merged', 'PR open to merged across all merge-queue stages'],
] as const;

/** All supplied attempts, independent of ledger line order. JSON contains aggregate metadata only. */
export function mergeQueueLatency(text: string | null) {
  const evidence = collectJobLatencyEvidence(text, mergePhases);
  return {
    ...buildJobLatencyReport(text, mergePhases, evidence),
    schema: 'pulse.merge-latency.v1' as const,
    queue_to_merge_timing: summarizeMergeQueueTiming(text, evidence.jobs),
  };
}
export type PulseMergeLatency = ReturnType<typeof mergeQueueLatency>;

function describeUnavailableReasons(reasons: Partial<Record<MergeQueueTimingUnavailableReason, number>>) {
  const entries = Object.entries(reasons).sort(([, a], [, b]) => (b ?? 0) - (a ?? 0));
  if (entries.length === 0) return 'unknown reason';
  const names: Record<MergeQueueTimingUnavailableReason, string> = {
    jobs_ledger_unreadable: 'jobs ledger unreadable',
    no_attempts: 'no attempts',
    missing_start_boundary: 'missing start boundary',
    missing_end_boundary: 'missing end boundary',
    ambiguous_start_boundary: 'repeated start boundary',
    ambiguous_end_boundary: 'repeated end boundary',
    invalid_start_time: 'invalid or missing start time',
    invalid_end_time: 'invalid or missing end time',
    reversed_boundaries: 'end before start',
    cross_pr_evidence: 'conflicting pull request evidence',
    overlapping_attempt: 'overlapping attempt evidence',
  };
  return entries.map(([reason, count]) => `${names[reason as MergeQueueTimingUnavailableReason]}${count === 1 ? '' : ` x${count}`}`).join(', ');
}

export function mergeQueueLatencyText(report: PulseMergeLatency): string {
  const lines = ['Merge queue timing (all supplied job attempts):'];
  if (report.queue_to_merge_timing.jobs === null) {
    lines.push('Queue to merge: unknown (jobs ledger unreadable).');
    return lines.join('\n');
  }
  if (report.queue_to_merge_timing.jobs === 0) {
    lines.push('Queue to merge: unknown (no supplied job attempts).');
    return lines.join('\n');
  }
  for (const stage of report.queue_to_merge_timing.stages) {
    const detail = stage.total_seconds === null
      ? `unknown (${describeUnavailableReasons(stage.unavailable_reasons)})`
      : `${stage.total_seconds}s total observed (${stage.measured_jobs} measured, ${stage.unavailable_jobs ?? 'unknown'} unavailable${stage.unavailable_jobs ? `: ${describeUnavailableReasons(stage.unavailable_reasons)}` : ''})`;
    lines.push(`${stage.label}: ${detail}.`);
  }
  return lines.join('\n');
}
