/**
 * telemetry-feed: fold the fleet jobs ledger (metrics/jobs.jsonl) into the
 * agent-quality telemetry journal (metrics/events.jsonl).
 *
 * `recordEvent` already validates, secret-refuses and self-compacts every
 * event, but nothing on the fleet side ever called it: events.jsonl only
 * ever received `decision` rows from `phm route`/`phm decide`, so the
 * session/usage/pr.* kinds `scoring.ts`, `phm metrics recommend` and the
 * telemetry-quality backlog read stayed empty while the fleet ran thousands
 * of jobs. This sync closes that gap the same way reward-feed closes the
 * reward-signals gap: a bounded tail read of jobs.jsonl, the router-outcome
 * fold for standing verdicts, and first-write-wins emission markers in a
 * sidecar journal so replays never duplicate usage (rollup SUMS usage
 * events — a duplicate would inflate token totals, the one number this
 * feed exists to make honest).
 *
 * What is emitted, per resolved job, at most once per distinct signature:
 *   session.started — earliest recorded dispatch (claim/batch_claim/launch,
 *     launch_dedupe reservations excluded) → resolution wall time.
 *   usage           — once per job, only when the finish row recorded both
 *     tokens_in and tokens_out; cached/cost/wall ride along when recorded.
 *     A later attempt's different usage can NOT be re-emitted (rollup sums),
 *     so the first resolved reading stands — the same newest-explicit-wins
 *     collapse the RouterOutcome fold itself applies to per-attempt rows.
 *   session.ended   — outcome mapped from the standing verdict: held merge
 *     or verified DONE-NOOP → 'success'; reverted/closed-unmerged/failed/
 *     nonzero-exit/non-publishable-empty → 'failure'; member 'deferred'
 *     task_outcome → 'abandoned'. A changed verdict emits a corrective
 *     ended row (journal order = last wins in the rollup).
 *   pr.merged       — held merge with an unambiguous PR identity.
 *   pr.reverted     — standing revert verdict with an unambiguous PR
 *     identity.
 *
 * Honest-unknown rules: jobs without dispatch evidence (never ran) emit
 * nothing; in-flight jobs (diff produced, merge pending) emit nothing;
 * fields the ledger never recorded stay absent, never zero-filled;
 * deployedToProduction is never claimed — no local ledger proves it.
 * Attribution: agent = lane (pool fallback), model/work_class/repo pass
 * through only when the fold recorded them.
 *
 * The marker journal (<ashlr>/metrics/telemetry-feed.jsonl) is the dedup
 * ledger of record — events.jsonl self-compacts independently and cannot
 * be trusted to retain every emission. It self-compacts on append like
 * events.jsonl does. A crash between event writes and the marker append
 * can re-emit on the next pass; that is a bounded duplicate, preferred
 * over a marker-first ordering that would silently lose the job forever.
 */
import { closeSync, constants as fsConstants, fstatSync, fsyncSync, openSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { hasRevertEvidence } from '../fleet/slot-yield.js';
import { ensurePrivateDirectory, readPrivateFileCapped } from '../verse/preferences.js';
import { fsyncDirectory } from '../util/durability.js';
import {
  defaultRouterRunsDir, foldRouterOutcomes, readLedgerTail,
  ROUTER_OUTCOME_LEDGER_LIMIT, ROUTER_OUTCOME_LEDGER_RELATIVE,
  type RouterOutcome,
} from '../router/outcomes.js';
import { latestRewardSignals, rewardSignalPath, type RewardSignalV1 } from './reward-signal.js';
import { recordEvent, type TelemetryInput } from './telemetry.js';
import {
  firstLedgerString, isPlainRecord, LEDGER_EVENT_KEYS, LEDGER_JOB_KEYS, parseLedgerTs,
} from './loop.js';

export const TELEMETRY_FEED_MARKER_RELATIVE = join('metrics', 'telemetry-feed.jsonl');
const MARKER_MAX_BYTES = 8 * 1024 * 1024;
const MARKER_KEEP_BYTES = 4 * 1024 * 1024;
const MARKER_READ_SLACK = 256 * 1024;
const FUTURE_SKEW_MS = 60_000;
/** Bound one daemon pass; the tail drains over subsequent passes. */
const MAX_EVENTS_PER_PASS = 1024;

const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;
const TS_KEYS = ['ts', 'timestamp', 'at', 'time'] as const;
const PHASE_KEYS = ['state', 'outcome', 'status', 'phase', 'result', 'conclusion'] as const;
const STAMP_KEYS = ['mergedAt', 'merged_at', 'closedAt', 'closed_at', 'revertedAt', 'reverted_at'] as const;
const PR_URL_KEYS = ['url', 'pr_url', 'prUrl', 'pr', 'html_url'] as const;
const TERMINAL_PHASES = new Set(['MERGED', 'CLOSED']);
const DISPATCH_EVENTS = new Set(['claim', 'batch_claim', 'launch']);
const BOUNDARY_EVENTS = new Set(['finish', 'task_outcome', 'outcome']);

export function telemetryFeedMarkerPath(home: string = ashlrHome()): string {
  return join(home, TELEMETRY_FEED_MARKER_RELATIVE);
}

function pullRequestKey(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const match = GITHUB_PULL_URL.exec(url.trim());
  if (!match) return null;
  return `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}`;
}

function rowTs(row: Record<string, unknown>): number | null {
  return parseLedgerTs(firstLedgerString(row, TS_KEYS));
}

function stampTs(row: Record<string, unknown>): number | null {
  for (const key of STAMP_KEYS) {
    const at = parseLedgerTs(row[key]);
    if (at !== null) return at;
  }
  return null;
}

function eventName(row: Record<string, unknown>): string {
  return (firstLedgerString(row, LEDGER_EVENT_KEYS) ?? '').toLowerCase();
}

function terminalPhase(row: Record<string, unknown>): string | null {
  for (const key of PHASE_KEYS) {
    const value = row[key];
    if (typeof value === 'string' && TERMINAL_PHASES.has(value.toUpperCase())) return value.toUpperCase();
  }
  return null;
}

/** Per-job raw evidence gathered in one pass over the jobs tail. */
interface JobScan {
  /** Dispatch-row timestamps (launch_dedupe reservations excluded). */
  dispatches: number[];
  /** Latest session-end boundary stamp. */
  endMs: number | null;
  /** Latest explicit revert evidence stamp. */
  revertMs: number | null;
  /** PR identities seen on the job's rows (size>1 means ambiguous). */
  prKeys: Set<string>;
}

function scanJobsLedger(text: string): Map<string, JobScan> {
  const scans = new Map<string, JobScan>();
  const scanOf = (job: string): JobScan => {
    let scan = scans.get(job);
    if (!scan) {
      scan = { dispatches: [], endMs: null, revertMs: null, prKeys: new Set() };
      scans.set(job, scan);
    }
    return scan;
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainRecord(raw)) continue;
    const job = firstLedgerString(raw, LEDGER_JOB_KEYS);
    if (!job) continue;
    const scan = scanOf(job);
    const ts = rowTs(raw);
    const event = eventName(raw);
    if (ts !== null) {
      if (DISPATCH_EVENTS.has(event) && raw['launch_dedupe'] !== true) scan.dispatches.push(ts);
      const stamp = stampTs(raw);
      if (BOUNDARY_EVENTS.has(event) || stamp !== null || terminalPhase(raw) !== null || hasRevertEvidence(raw)) {
        const at = stamp ?? ts;
        if (scan.endMs === null || at > scan.endMs) scan.endMs = at;
      }
      if (hasRevertEvidence(raw)) {
        const at = stamp ?? ts;
        if (scan.revertMs === null || at > scan.revertMs) scan.revertMs = at;
      }
    }
    for (const key of PR_URL_KEYS) {
      const prKey = pullRequestKey(raw[key]);
      if (prKey !== null) scan.prKeys.add(prKey);
    }
  }
  return scans;
}

export type TelemetryFeedOutcome = 'success' | 'failure' | 'abandoned';

/**
 * Map the standing router verdict to a telemetry session outcome, or null
 * when the job has no resolved terminal evidence (in-flight, queued,
 * launch-decision-only). Precedence: merge lifecycle verdicts outrank the
 * recorded no-op verdict, which outranks per-attempt finish evidence.
 */
export function telemetryFeedOutcome(o: RouterOutcome): TelemetryFeedOutcome | null {
  const heldMerge = o.merged === true && o.reverted !== true;
  if (heldMerge) return 'success';
  if (o.reverted === true || o.merged === false) return 'failure';
  if (o.noop === true) return 'success';
  if (o.task_outcome === 'deferred') return 'abandoned';
  if (o.task_outcome === 'failed' || o.task_outcome === 'unreported') return 'failure';
  if (o.empty === true) {
    return o.empty_class === 'no_diff' || o.empty_tag === 'already_done' || o.empty_tag === 'no_change_needed'
      ? 'success' : 'failure';
  }
  if (o.failure_class !== null || (o.exit_code !== null && o.exit_code !== 0)) return 'failure';
  return null;
}

interface PlannedEvent {
  mark: string;
  input: TelemetryInput;
}

/**
 * Plan one job's emissions against the marker set. Pure: no I/O; `nowMs`
 * only bounds future-dated stamps.
 */
export function planJobEmissions(
  o: RouterOutcome,
  scan: JobScan | undefined,
  reward: RewardSignalV1 | undefined,
  seen: ReadonlySet<string>,
  nowMs: number,
): PlannedEvent[] {
  const outcome = telemetryFeedOutcome(o);
  if (outcome === null) return [];
  const stampRewardMerge = reward?.merged === true ? parseLedgerTs(reward.mergedAt) : null;
  const endMs = stampRewardMerge ?? scan?.endMs ?? null;
  if (endMs === null || endMs > nowMs + FUTURE_SKEW_MS) return [];
  const startMs = (scan?.dispatches ?? [])
    .filter((at) => at <= endMs && at <= nowMs + FUTURE_SKEW_MS)
    .reduce<number | null>((min, at) => (min === null || at < min ? at : min), null);
  if (startMs === null || endMs < startMs) return [];

  const base = {
    sessionId: o.job_id,
    agent: o.lane ?? reward?.pool ?? 'unknown',
    ...(o.model !== null ? { model: o.model } : {}),
    ...(o.work_class !== null ? { taskType: o.work_class } : {}),
    ...(o.repo !== null ? { repo: o.repo } : {}),
  };
  const iso = (ms: number): string => new Date(ms).toISOString();
  const planned: PlannedEvent[] = [];
  const push = (mark: string, input: TelemetryInput): void => {
    if (!seen.has(JSON.stringify([o.job_id, mark]))) planned.push({ mark, input });
  };

  push('s', { kind: 'session.started', ...base, ts: iso(startMs) });
  if (o.tokens_in !== null && o.tokens_out !== null) {
    push('u', {
      kind: 'usage', ...base,
      inputTokens: o.tokens_in,
      outputTokens: o.tokens_out,
      ...(o.tokens_cache_read !== null ? { cachedTokens: o.tokens_cache_read } : {}),
      ...(o.cost_usd !== null ? { costUsd: o.cost_usd } : {}),
      ...(o.wall_s !== null ? { wallMs: Math.round(o.wall_s * 1000) } : {}),
      ts: iso(endMs),
    });
  }
  push(`e:${outcome}`, { kind: 'session.ended', ...base, outcome, wallMs: endMs - startMs, ts: iso(endMs) });

  const prKeys = scan?.prKeys;
  if (prKeys !== undefined && prKeys.size === 1) {
    const key = [...prKeys][0]!;
    const hash = key.lastIndexOf('#');
    const repo = key.slice(0, hash);
    const number = Number.parseInt(key.slice(hash + 1), 10);
    if (/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repo) && Number.isSafeInteger(number) && number > 0) {
      if (o.merged === true && o.reverted !== true) {
        push(`m:${key}`, {
          kind: 'pr.merged', ...base,
          pr: {
            repo, number,
            ...(o.diff_files !== null ? { files: o.diff_files } : {}),
            ...(o.ci_first_pass !== null ? { ciPassedFirstTry: o.ci_first_pass } : {}),
          },
          ts: iso(stampRewardMerge ?? endMs),
        });
      }
      if (o.reverted === true) {
        push(`r:${key}`, {
          kind: 'pr.reverted', ...base,
          pr: { repo, number },
          ts: iso(scan?.revertMs ?? endMs),
        });
      }
    }
  }
  return planned;
}

interface MarkerSeen { seen: Set<string>; truncated: boolean }

function readMarkers(path: string): MarkerSeen {
  const file = readPrivateFileCapped(path, MARKER_MAX_BYTES);
  if (file === null) return { seen: new Set(), truncated: false };
  const seen = new Set<string>();
  for (const line of file.text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (isPlainRecord(row) && row['v'] === 1 && typeof row['job'] === 'string' && typeof row['k'] === 'string') {
        seen.add(JSON.stringify([row['job'], row['k']]));
      }
    } catch {
      // Tolerant read: a malformed marker line is ignored, never fatal.
    }
  }
  return { seen, truncated: file.truncated };
}

/**
 * Rewrite the marker journal keeping the newest complete lines within
 * MARKER_KEEP_BYTES, read as a tail so only the newest bytes are kept.
 * Best effort: a failed compaction leaves the file for the next pass.
 */
async function compactMarkerJournal(path: string): Promise<void> {
  try {
    const tail = await readLedgerTail(path, MARKER_KEEP_BYTES + MARKER_READ_SLACK);
    if (tail.state !== 'read' || !tail.truncated) return;
    const dir = dirname(path);
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, tail.text, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      try { unlinkSync(tmp); } catch { /* temp may never have been created */ }
      return;
    }
    fsyncDirectory(dir);
  } catch {
    // Compaction is an optimisation; dedup still works on the larger file.
  }
}

async function appendMarkers(path: string, rows: readonly { job: string; k: string }[], nowMs: number): Promise<void> {
  if (rows.length === 0) return;
  const dir = dirname(path);
  ensurePrivateDirectory(dir);
  try {
    if (statSync(path).size > MARKER_MAX_BYTES - MARKER_READ_SLACK) await compactMarkerJournal(path);
  } catch {
    // Missing or unreadable marker file: append creates it below.
  }
  const payload = rows.map((row) => JSON.stringify({ v: 1, job: row.job, k: row.k, at: new Date(nowMs).toISOString() }) + '\n').join('');
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollow, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error('Unsafe telemetry-feed marker file.');
    }
    writeSync(fd, payload);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDirectory(dir);
}

export interface TelemetryFeedSyncOptions {
  /** Runs dir holding metrics/jobs.jsonl; defaults to the fleet runs dir. */
  runsDir?: string;
  /** Injected jobs-ledger text (tests); skips the tail read when present. */
  jobsText?: string;
  /** Standing reverted PR keys for the outcome fold; absent = no side-ledger join. */
  revertedPrKeys?: ReadonlySet<string>;
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * The jobs-ledger evidence state one pass observed: the tail read's own
 * state ('read' | 'missing' | 'unreadable' | 'not-file'), 'injected'
 * when the caller supplied jobsText (tests — no ledger was read), or
 * 'unreported' when the pass ended before the read ran (clock failure,
 * abort, throw). The pass journal classifies the adverse states.
 */
export type TelemetryFeedJobsState =
  | 'read' | 'missing' | 'unreadable' | 'not-file' | 'injected' | 'unreported';

export interface TelemetryFeedSyncResult {
  state: 'ok' | 'skipped' | 'error';
  jobsPath: string;
  markerPath: string;
  jobsTruncated: boolean;
  /** Jobs-ledger tail state for this pass — see TelemetryFeedJobsState. */
  jobsState: TelemetryFeedJobsState;
  jobsFolded: number;
  resolved: number;
  emitted: { started: number; usage: number; ended: number; merged: number; reverted: number };
  deferred: number;
  /**
   * Planned events recordEvent refused at the write boundary (contract
   * or secret-shape violations, unsafe journal file). Refused events
   * stay unmarked and retry every pass, so a sustained count means the
   * channel is dropping evidence while state stays 'ok' — the pass
   * journal's 'refused-events' signal. A measured count: 0 means every
   * attempted write landed, including on passes that planned nothing.
   */
  refused: number;
  detail?: string;
}

/**
 * One bounded pass: read the jobs tail, fold standing outcomes, emit any
 * not-yet-marked telemetry events, then append the markers. Never throws —
 * every failure lands in `state`/`detail` for the daemon's phase log.
 */
export async function syncTelemetryEventsFromLedgers(
  opts: TelemetryFeedSyncOptions = {},
): Promise<TelemetryFeedSyncResult> {
  const now = opts.now ?? Date.now;
  const nowMs = now();
  const jobsPath = opts.jobsText !== undefined
    ? '(injected)'
    : join(defaultRouterRunsDir(opts.runsDir), ROUTER_OUTCOME_LEDGER_RELATIVE);
  const markerPath = telemetryFeedMarkerPath();
  const empty = { started: 0, usage: 0, ended: 0, merged: 0, reverted: 0 };
  const result = (state: TelemetryFeedSyncResult['state'], extra: Partial<TelemetryFeedSyncResult> = {}): TelemetryFeedSyncResult => ({
    state, jobsPath, markerPath, jobsTruncated: false, jobsState: 'unreported', jobsFolded: 0, resolved: 0,
    emitted: { ...empty }, deferred: 0, refused: 0, ...extra,
  });
  if (!Number.isFinite(nowMs)) return result('error', { detail: 'clock returned a non-finite time' });
  try {
    if (opts.signal?.aborted) return result('skipped', { detail: 'aborted' });

    let jobsText = opts.jobsText;
    let jobsTruncated = false;
    let jobsState: TelemetryFeedJobsState = 'injected';
    if (jobsText === undefined) {
      const tail = await readLedgerTail(jobsPath, ROUTER_OUTCOME_LEDGER_LIMIT);
      if (tail.state !== 'read') {
        if (tail.state === 'missing') return result('ok', { jobsState: 'missing', detail: 'jobs ledger absent' });
        return result('error', { jobsState: tail.state, detail: `jobs ledger ${tail.state}` });
      }
      jobsText = tail.text;
      jobsTruncated = tail.truncated;
      jobsState = 'read';
    }

    const markers = readMarkers(markerPath);
    if (markers.truncated) {
      return result('error', { detail: 'telemetry-feed marker journal exceeds read cap; refusing to risk duplicate emissions' });
    }

    const outcomes = foldRouterOutcomes(jobsText, { revertedPrKeys: opts.revertedPrKeys });
    const scans = scanJobsLedger(jobsText);
    const rewards = new Map<string, RewardSignalV1>();
    for (const row of latestRewardSignals(rewardSignalPath())) rewards.set(row.jobId, row);

    const pendingMarkers: { job: string; k: string }[] = [];
    const emitted = { ...empty };
    let resolved = 0;
    let deferred = 0;
    let refused = 0;
    let eventCount = 0;

    for (const o of outcomes.outcomes) {
      if (opts.signal?.aborted) break;
      if (telemetryFeedOutcome(o) !== null) resolved++;
      const planned = planJobEmissions(o, scans.get(o.job_id), rewards.get(o.job_id), markers.seen, nowMs);
      for (const { mark, input } of planned) {
        if (eventCount >= MAX_EVENTS_PER_PASS) {
          deferred++;
          continue;
        }
        try {
          recordEvent(input);
        } catch {
          // Refused event (e.g. secret-shaped field) stays unmarked for
          // retry — counted so a pass whose every write is refused stops
          // looking identical to a healthy quiet window.
          refused++;
          continue;
        }
        markers.seen.add(JSON.stringify([o.job_id, mark]));
        pendingMarkers.push({ job: o.job_id, k: mark });
        eventCount++;
        if (mark === 's') emitted.started++;
        else if (mark === 'u') emitted.usage++;
        else if (mark.startsWith('e:')) emitted.ended++;
        else if (mark.startsWith('m:')) emitted.merged++;
        else if (mark.startsWith('r:')) emitted.reverted++;
      }
    }

    await appendMarkers(markerPath, pendingMarkers, nowMs);
    return result('ok', {
      jobsState, jobsTruncated, jobsFolded: outcomes.outcomes.length, resolved, emitted, deferred, refused,
    });
  } catch (err) {
    return result('error', { detail: err instanceof Error ? err.message : String(err) });
  }
}
