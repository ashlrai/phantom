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

/** Pair unique, ordered boundaries within a recorded dispatch attempt when launch evidence exists. */
export function jobLatency(text: string | null, phases: readonly (readonly [string, string, string, string])[] = jobPhases) {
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
  const results = phases.map(([phase, start, end, fix]) => {
    const samples: number[] = [];
    for (const [id, events] of jobs) {
      const a = events.get(start), b = events.get(end);
      if (a?.times.size !== 1 || b?.times.size !== 1) continue;
      const [from] = a.times, [to] = b.times;
      if (from === undefined || to === undefined || !Number.isFinite(from) || !Number.isFinite(to) || to < from) continue;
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
      if (prs.size > 1) continue;
      // With tied timestamps, only a launch boundary itself proves which
      // attempt started the phase. An undated launch could fall anywhere.
      if (end !== 'launch' && [...(events.get('launch')?.times ?? [])].some(at =>
        !Number.isFinite(at) || (at <= to && (at > from || (at === from && start !== 'launch'))))) continue;
      // A member claim may start another attempt, but does not prove execution.
      if ([...(events.get('batch_claim')?.times ?? [])].some(at => !Number.isFinite(at) || (from <= at && at <= to))) continue;
      // Queue wait includes admission retries. For other phases a tied claim
      // is ambiguous unless the phase starts at its own recorded launch.
      if (start !== 'queued' && [...(events.get('claim')?.times ?? [])].some(at =>
        !Number.isFinite(at) || (at <= to && (at > from || (at === from && start !== 'launch'))))) continue;
      samples.push((to - from) / 1000);
      if (phases === jobPhases && phase === 'checkout') {
        checkout.push(to - from);
        const values = recovery.get(id);
        if (values?.size === 1) recoverySamples.push(...values);
      }
    }
    return { phase, measured_jobs: samples.length, missing_jobs: text === null ? null : jobs.size - samples.length,
      total_seconds: samples.length ? samples.reduce((a, b) => a + b, 0) : null, fix_line: fix };
  });
  const recoveries = sum(recoverySamples);
  return { schema: 'fleet.job-latency.v1' as const, known: text !== null, jobs: text === null ? null : jobs.size, ignored_events: text === null ? null : ignored, phases: results,
    ...(phases === jobPhases ? { git_contention: { checkout_p90_ms: p90(checkout), checkout_measured_jobs: checkout.length || null,
      recovery_measured_jobs: recoveries.samples,
      manual_recoveries_per_100_observed_jobs: recoveries.total === null ? null : 100 * recoveries.total / recoverySamples.length,
      slow_fetch_ms: SLOW_FETCH_MS, repositories: git.length ? summarizeRepositories(git) : null,
      machines: git.length ? summarizeGit(git) : null } } : {}),
    top_wastes: results.filter(r => r.total_seconds !== null).sort((a, b) => b.total_seconds! - a.total_seconds!) };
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
  return { ...jobLatency(text, mergePhases), schema: 'pulse.merge-latency.v1' as const };
}
export type PulseMergeLatency = ReturnType<typeof mergeQueueLatency>;
export function mergeQueueLatencyText(report: PulseMergeLatency): string {
  return ['Merge queue stages (all supplied job attempts):', ...report.phases.map(p =>
    `${p.fix_line}: ${p.total_seconds === null ? 'unknown' : `${p.total_seconds}s total observed`} (${p.measured_jobs} measured, ${p.missing_jobs ?? 'unknown'} unknown).`)].join('\n');
}
