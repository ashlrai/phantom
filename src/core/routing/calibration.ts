import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { ledgerPhase, ledgerStateTokens } from '../fleet/empty-cause.js';
import { isNodePoolLedgerRow, ledgerJobId, ledgerLifecycleEvent, ledgerOutcomeState } from '../fleet/jobs-ledger-dialect.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { isRewardSignalV1 } from '../metrics/reward-signal.js';

type Row = Record<string, unknown>;
const OUTCOME_EVENTS = new Set(['outcome', 'result', 'resolved', 'resolution']);
type Metric = { predicted: number | null; actual: number | null; paired: number };
export interface CalibrationArm {
  arm: string;
  jobs: number;
  resolved: number;
  observedMergeRate: number | null;
  mergeRate: Metric;
  brier: number | null;
  tokens: Metric;
  wallTimeMs: Metric;
}
export interface CalibrationReport {
  schemaVersion: 1;
  arms: CalibrationArm[];
  unmatchedPosthogRuns: number;
}
interface Job {
  arm?: string;
  prediction?: number;
  predictedTokens?: number;
  predictedWallTimeMs?: number;
  tokens?: number;
  wallTimeMs?: number;
  started?: number;
  finished?: number;
  merged?: boolean;
  launched: boolean;
  launchReceipt?: Row;
  batchLanes?: Set<string>;
  batchClaimTimes?: Set<number | null>;
  rewardArm?: string;
  /** Reward signals can account for reversions after the PR merged. */
  rewardMerged?: boolean;
}

function object(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}
function field(row: Row, ...names: string[]): unknown {
  for (const name of names) if (row[name] !== undefined && row[name] !== null) return row[name];
  return undefined;
}
function posthogJobId(row: Row): string | undefined {
  const ids = new Set([row['jobId'], row['job_id']].filter(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  ));
  return ids.size === 1 ? ids.values().next().value : undefined;
}
function observedArm(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const arm = value.trim();
    if (arm && arm.toLowerCase() !== 'unknown') return arm;
  }
  return undefined;
}
function numberField(row: Row, names: string[], max = Infinity): number | undefined {
  const value = field(row, ...names);
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) throw new Error(`Invalid ${names[0]}`);
  return value;
}
function timestamp(row: Row, ambiguousAsUnknown = false): number | undefined {
  let observed: number | undefined;
  for (const key of ['timestamp', 'at', 'time', 'ts']) {
    const value = row[key];
    if (value === undefined || value === null) continue;
    const parsed = parseLedgerTs(value);
    if (parsed === null || (observed !== undefined && observed !== parsed)) {
      if (ambiguousAsUnknown) return undefined;
      throw new Error(parsed === null ? 'Invalid event timestamp' : 'Conflicting event timestamps');
    }
    observed = parsed;
  }
  return observed;
}
function assign<K extends keyof Job>(job: Job, key: K, value: Job[K] | undefined): void {
  if (value === undefined) return;
  if (job[key] !== undefined && job[key] !== value) throw new Error(`Conflicting ${key} for a job`);
  job[key] = value;
}
function outcome(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const verdict = value.trim().toLowerCase();
  if (verdict === 'merged') return true;
  if (['not_merged', 'not-merged', 'closed', 'rejected', 'failed'].includes(verdict)) return false;
  return undefined;
}
function metrics(job: Job, row: Row): void {
  assign(job, 'prediction', numberField(row, ['predictedMergeRate', 'predicted_merge_rate', 'predictedMergeProbability', 'predicted_merge_probability'], 1));
  assign(job, 'predictedTokens', numberField(row, ['predictedTokens', 'predicted_tokens']));
  assign(job, 'predictedWallTimeMs', numberField(row, ['predictedWallTimeMs', 'predicted_wall_time_ms']));
  assign(job, 'tokens', numberField(row, ['tokens', 'totalTokens', 'total_tokens', 'tokens_total', 'tokensTotal']));
  assign(job, 'wallTimeMs', numberField(row, ['wallTimeMs', 'wall_time_ms', 'duration_ms']));
}
function parseJsonl(input: string): Row[] {
  return input.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error(`Invalid JSON at jobs line ${index + 1}`); }
    const row = object(value);
    if (!row) throw new Error(`Invalid event at jobs line ${index + 1}`);
    return [row];
  });
}
function parseExport(input: string): Row[] {
  let value: unknown;
  try { value = JSON.parse(input); } catch { throw new Error('Invalid PostHog JSON export'); }
  const container = object(value);
  const rows = Array.isArray(value) ? value : container?.['results'];
  if (!Array.isArray(rows)) throw new Error('PostHog export must be an array or an object with results');
  return rows.map((entry: unknown) => {
    const row = object(entry);
    if (!row) throw new Error('Invalid PostHog run');
    return object(row['properties']) ?? row;
  });
}
function pair(jobs: Job[], prediction: (job: Job) => number | undefined, actual: (job: Job) => number | undefined): Metric {
  const pairs = jobs.flatMap((job) => {
    const p = prediction(job); const a = actual(job);
    return p === undefined || a === undefined ? [] : [{ p, a }];
  });
  return {
    predicted: pairs.length ? pairs.reduce((sum, item) => sum + item.p / pairs.length, 0) : null,
    actual: pairs.length ? pairs.reduce((sum, item) => sum + item.a / pairs.length, 0) : null,
    paired: pairs.length,
  };
}
/** Join per-job predictions with recorded dispatch and outcome evidence. */
export function calibrateRouting(jobsJsonl: string, posthogJson?: string): CalibrationReport {
  const jobs = new Map<string, Job>();
  const reservationTimes = new Map<string, Set<number | null>>();
  const rows = parseJsonl(jobsJsonl);
  let recognized = 0;
  for (const row of rows) {
    // Reward-signal rows (metrics/reward-signals.jsonl) are complete per-job
    // outcome records. They join with launch predictions by jobId and supply
    // the verified outcome side the router calibrates against.
    if (isRewardSignalV1(row)) {
      recognized++;
      const job = jobs.get(row.jobId) ?? { launched: false };
      jobs.set(row.jobId, job);
      assign(job, 'rewardArm', observedArm(row.pool));
      assign(job, 'rewardMerged', row.merged);
      continue;
    }
    const id = ledgerJobId(row);
    if (isNodePoolLedgerRow(row) || id?.startsWith('RQ-BATCH-')) continue;
    const terminalPhases = new Set(ledgerStateTokens(row).filter((value) => value === 'MERGED' || value === 'CLOSED'));
    const phase = terminalPhases.values().next().value ?? ledgerPhase(row);
    const event = ledgerLifecycleEvent(row, phase);
    if (id && event === 'claim' && row['launch_dedupe'] === true && row['launched'] !== false) {
      const times = reservationTimes.get(id) ?? new Set<number | null>();
      times.add(timestamp(row, true) ?? null);
      reservationTimes.set(id, times);
    }
    const state = ledgerOutcomeState(row, event, phase);
    const eventVerdict = event === 'merged' ? true : event === 'closed' ? false : undefined;
    const isOutcomeEvent = eventVerdict !== undefined || OUTCOME_EVENTS.has(event ?? '');
    if (state === null && !isOutcomeEvent && !['launch', 'batch_claim', 'finish', 'publish'].includes(event ?? '')) continue;
    recognized++;
    if (row['launched'] === false) continue;
    if (state !== null && terminalPhases.size > 1) throw new Error('Conflicting merged verdicts on a job receipt');
    if (!id) throw new Error('Event is missing job ID');
    const job = jobs.get(id) ?? { launched: false };
    jobs.set(id, job);
    if (event === 'batch_claim') {
      const lane = observedArm(row['lane'], row['pool'], row['arm']);
      job.batchLanes ??= new Set();
      if (lane) job.batchLanes.add(lane);
      job.batchClaimTimes ??= new Set();
      job.batchClaimTimes.add(timestamp(row, true) ?? null);
    }
    if (event === 'launch') {
      if (job.launched) {
        if (job.launchReceipt && isDeepStrictEqual(row, job.launchReceipt)) continue;
        throw new Error('Duplicate launch for a job');
      }
      job.launched = true;
      assign(job, 'arm', observedArm(row['arm'], row['lane'], row['pool']));
      assign(job, 'started', timestamp(row));
      if (job.started !== undefined) job.launchReceipt = row;
    }
    if (event === 'finish') {
      assign(job, 'finished', timestamp(row));
      const seconds = numberField(row, ['wall_s'], Number.MAX_VALUE / 1000);
      if (field(row, 'wallTimeMs', 'wall_time_ms', 'duration_ms') === undefined && seconds !== undefined) {
        assign(job, 'wallTimeMs', seconds * 1000);
      }
    }
    const terminalVerdict = state === 'MERGED' ? true : state === 'CLOSED' ? false : undefined;
    const reportedVerdicts = isOutcomeEvent
      ? [row['merged'], row['outcome'], row['result'], row['status']].map(outcome)
      : [terminalVerdict !== undefined && typeof row['merged'] === 'boolean' ? row['merged'] : undefined];
    const verdicts = new Set([eventVerdict, terminalVerdict, ...reportedVerdicts]);
    verdicts.delete(undefined);
    if (verdicts.size > 1 || (row['merged'] === true && terminalPhases.has('CLOSED'))) {
      throw new Error('Conflicting merged verdicts on a job receipt');
    }
    assign(job, 'merged', verdicts.values().next().value);
    metrics(job, row);
  }
  if (rows.length && !recognized) throw new Error('No recognized dispatch events');
  let unmatchedPosthogRuns = 0;
  if (posthogJson !== undefined) for (const row of parseExport(posthogJson)) {
    const id = posthogJobId(row);
    const job = id ? jobs.get(id) : undefined;
    if (!job || (!job.launched && !job.batchLanes && job.rewardMerged === undefined)) { unmatchedPosthogRuns++; continue; }
    metrics(job, row);
  }
  const groups = new Map<string, Job[]>();
  for (const [jobId, job] of jobs) {
    if (!job.launched && !job.batchLanes && job.rewardMerged === undefined) throw new Error('Event has no matching launch');
    if (!job.launched) {
      // A reward can describe a different attempt from the dispatch receipts.
      job.arm = job.batchLanes
        ? (job.batchLanes.size === 1 ? job.batchLanes.values().next().value : undefined)
        : job.rewardArm;
    }
    job.arm ??= 'unknown';
    job.merged = job.rewardMerged ?? job.merged;
    const started = job.started;
    const finished = job.finished;
    if (started !== undefined && finished !== undefined) {
      if (finished < started) throw new Error('Finish precedes launch');
      const ambiguous = [...(job.batchClaimTimes ?? [])].some(
        (claim) => claim === null || (claim >= started && claim <= finished),
      );
      const reservedAgain = [...(reservationTimes.get(jobId) ?? [])].some(
        (claim) => claim === null || (claim > started && claim <= finished),
      );
      if (job.wallTimeMs === undefined && !ambiguous && !reservedAgain) job.wallTimeMs = finished - started;
    }
    const group = groups.get(job.arm) ?? [];
    group.push(job); groups.set(job.arm, group);
  }
  const arms = [...groups.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([arm, group]): CalibrationArm => {
    const resolved = group.filter((job) => job.merged !== undefined);
    const mergeRate = pair(group, (job) => job.prediction, (job) => job.merged === undefined ? undefined : Number(job.merged));
    const scored = group.filter((job) => job.prediction !== undefined && job.merged !== undefined);
    return { arm, jobs: group.length, resolved: resolved.length,
      observedMergeRate: resolved.length ? resolved.filter((job) => job.merged === true).length / resolved.length : null,
      mergeRate,
      brier: scored.length ? scored.reduce((sum, job) => sum + (job.prediction! - Number(job.merged)) ** 2 / scored.length, 0) : null,
      tokens: pair(group, (job) => job.predictedTokens, (job) => job.tokens),
      wallTimeMs: pair(group, (job) => job.predictedWallTimeMs, (job) => job.wallTimeMs),
    };
  });
  return { schemaVersion: 1, arms, unmatchedPosthogRuns };
}
export function readCalibration(jobsPath: string, posthogPath?: string): CalibrationReport {
  return calibrateRouting(readFileSync(jobsPath, 'utf8'), posthogPath === undefined ? undefined : readFileSync(posthogPath, 'utf8'));
}
export function calibrationMarkdown(report: CalibrationReport): string {
  const format = (n: number | null): string => n === null ? 'n/a' : Number(n.toFixed(4)).toString();
  const metric = (m: Metric): string => `${format(m.predicted)} / ${format(m.actual)} (${m.paired})`;
  const lines = ['# Router calibration', '', 'Predicted / actual values use paired jobs. Observed merge rate uses all resolved jobs. Wall time is in milliseconds.', '',
    '| Arm | Jobs | Resolved | Merge rate | Brier | Tokens | Wall time ms | Observed merge rate |',
    '| --- | ---: | ---: | --- | ---: | --- | --- | ---: |'];
  for (const a of report.arms) lines.push(`| ${a.arm.replace(/[|\\\r\n]/g, ' ')} | ${a.jobs} | ${a.resolved} | ${metric(a.mergeRate)} | ${format(a.brier)} | ${metric(a.tokens)} | ${metric(a.wallTimeMs)} | ${format(a.observedMergeRate)} |`);
  lines.push('', `Unmatched PostHog runs: ${report.unmatchedPosthogRuns}`, '');
  return lines.join('\n');
}
