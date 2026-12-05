/**
 * session-lifecycle.ts — the fleet producer for the telemetry session and
 * usage kinds.
 *
 * `metrics/events.jsonl` carries `session.started`/`session.ended`/`usage`
 * rows in its event vocabulary, and the scoring rollup, the UCB1 allocator
 * and the telemetry quality/capture feeds all read them — but nothing ever
 * wrote them: `recordEvent`'s only callers were the decide path and the
 * manual `phm metrics record` command, so every session consumer saw an
 * empty channel (the sibling pr-lifecycle.ts closed the same gap for the
 * pr.* kinds). This module closes the session side. On resident daemon
 * ticks (the `session-telemetry-sync` off-tick job, gated on
 * `foundry.selfImprove`) it folds the tail of the fleet jobs ledger
 * (`<runs>/metrics/jobs.jsonl`) into `session.started`/`session.ended`/
 * `usage` telemetry inputs and appends them with `recordEvent`.
 *
 * THE RULES, and why:
 *   - LAUNCH/FINISH/LAUNCH_FAILED ROWS ONLY. A `session.started` row is
 *     emitted per recorded `launch` event — dispatchd's own attempt
 *     boundary, the same row yieldTally and outcome-learning treat as a
 *     run start. A `session.ended` row is emitted per recorded `finish`
 *     event — the reap that closed the attempt — and per recorded
 *     `launch_failed` event, dispatchd's classified verdict that the
 *     launcher exited without the `launched` marker: that attempt ended
 *     without a run verdict, so the row is `abandoned` and its wall is
 *     the launch→failure stamp delta (the receipt records no `wall_s`).
 *     Both `action: 'retry'` and `action: 'give_up'` receipts count —
 *     each is one dead attempt, and a retry's replacement is a fresh
 *     `launch`. `claim`, `batch_claim`, `publish`, `outcome`,
 *     `launch_terminal` and every other event name produce no session
 *     row: `launch_terminal` fires on PAUSED/HELD deferrals,
 *     BRANCH_IN_WORKTREE skips and spawn failures that never wrote a
 *     `launch` row — queue machinery, not a session death — and the
 *     rest are queue, publish or launch machinery evidence, not session
 *     lifecycle. A job whose launch, finish or failure falls outside
 *     the retained tail simply has no row — open sessions stay open,
 *     never fabricated closed.
 *   - BATCH WRAPPERS AND NODE-POOL ROWS NEVER SESSION. `RQ-BATCH-*`
 *     session ids, launch/finish rows carrying a positive `batch_size`,
 *     and the node-pool producer schemas are shared infrastructure or a
 *     different dialect — the same exclusions every sibling jobs-ledger
 *     fold applies. Batch members get `batch_claim`/`task_outcome` rows,
 *     never `launch`/`finish`, so they emit nothing here; their merged-PR
 *     credit still lands through pr-lifecycle's own channel.
 *   - THE OUTCOME IS THE ROW'S OWN VERDICT. `session.ended.outcome`
 *     maps the finish row's recorded evidence, never a guess:
 *       'abandoned' — `exit_code` 124 (launch timeout: cut off before a
 *         verdict) or `empty: true` with no recorded verdict
 *         (`empty_class` 'unknown', re-derived for pre-field rows the way
 *         outcome-learning's ledgerEmptyFailureKind does);
 *       'failure' — a nonzero `exit_code`, `empty_class` 'error', or a
 *         recorded `failure_reason`/`failure_class` label;
 *       'success' — everything else: the run finished and produced
 *         publishable work, or finished `empty` with the healthy
 *         `no_diff` class (a legitimate no-op is a completed run, matching
 *         launch_precheck's own rule that it is never a failure).
 *     `pool_error` alone never decides: it can ride a finish whose diff
 *     still publishes, so it only fails the run through the `empty_class`
 *     'error' verdict it feeds. `wallMs` is `wall_s` * 1000 when the
 *     dispatcher recorded it, else the finish-minus-launch stamp delta
 *     when both are parseable, else the ended row is skipped — a
 *     session.ended without an honest wall time is not emitted.
 *   - USAGE CARRIES ONE RECORDED MEASURE. A `usage` row is emitted per
 *     finish row when the ledger recorded an honest token measure: BOTH
 *     `tokens_in` and `tokens_out` (the Claude/Devin lanes' real
 *     input/output split, emitted as `inputTokens`/`outputTokens`), or —
 *     when the split is absent — a recorded `tokens_total` (the Codex
 *     lanes' only reading, emitted as `totalTokens` with no fabricated
 *     split). A finish recording neither emits no usage row rather than
 *     invent one, and a row never carries both measures: the split is
 *     the finer evidence and wins when present. `cachedTokens` is the
 *     recorded `tokens_cache_read` (cache-served input). Each usage row
 *     is one finish event's recorded usage; per-attempt attribution
 *     follows the ledger's own finish rows.
 *   - COSTUSD JOINS API-SPEND PER ATTEMPT. The jobs ledger records no
 *     dollar cost — `acus` are not dollars and `cost` is always null —
 *     so `usage.costUsd`, which the scoring rollup's valuePerUsd and
 *     the dashboard's cost-per-day read, comes from the dispatch
 *     collector's `<runs>/metrics/api-spend.jsonl` instead.
 *     `foldSpendCalls` keeps each job's dated, priced call receipts
 *     (the same row dialect and cost_estimated inclusion
 *     foldSpendCosts applies) and `attachSpendCosts` sums the calls
 *     falling inside each usage row's attempt window —
 *     (previous usage finish, this finish] — so every dated call lands
 *     in exactly one window and a job-total can never be counted once
 *     per attempt. A receipt that cannot be priced or dated poisons
 *     the whole job (every window would be a lower bound); a truncated
 *     spend tail withholds every costUsd; absent spend evidence stays
 *     absent — unknown, never zero.
 *   - ATTRIBUTION IS THE ROW'S OWN EVIDENCE. `agent` is the event row's
 *     lane/pool/arm (or the job's single observed lane, else 'unknown');
 *     `model` and `repo` come from the row or the job's single observed
 *     value and stay absent when evidence conflicts — the same
 *     honesty rule pr-lifecycle applies. `strategy` is the dispatch's
 *     recorded queue `tier` (frontier/work/mid/fast — the resourcing
 *     strategy the launch chose), taken from the row or the job's single
 *     observed tier and absent when the ledger recorded none or tiers
 *     disagree; it is the only strategy evidence jobs.jsonl holds, so
 *     the byStrategy leaderboard and recommend()'s agent|strategy arm
 *     matching finally see real per-tier session outcomes instead of a
 *     permanently empty 'default' bucket. `taskType` is never a
 *     jobs-ledger field — the ledger records no task type — so each
 *     candidate instead joins the market's own classification: the
 *     job's newest `work_class` across the work-market route_decision
 *     tail, folded by the same latest-decision rule the router-outcome
 *     report applies. That gives `recommend`'s per-task-type UCB1 real
 *     session evidence instead of an always-empty channel. A job with
 *     no recorded decision, an unparseable class, or same-timestamp
 *     receipts that disagree stays unclassified, and first-write-wins
 *     keeps already-journaled rows as recorded.
 *   - FIRST WRITE WINS. `(kind, sessionId, ts)` tuples already in the
 *     telemetry journal are never reconsidered, so a sliding tail cannot
 *     rewrite history; `recordEvent` mints fresh row ids, so the dedup
 *     key is content, not id. Rows dated after the observation time are
 *     ignored entirely.
 *   - BOUNDED AND BEST-EFFORT. The jobs tail uses the router-outcome 16
 *     MiB bound; syncSessionLifecycleTelemetry never throws — ledger
 *     problems come back as `state`, an unreadable telemetry journal
 *     fails closed (no dedup possible means no writes), and per-row write
 *     failures are counted, never raised.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isNodePoolLedgerRow } from '../fleet/jobs-ledger-dialect.js';
import { ledgerEventName } from '../fleet/empty-cause.js';
import { isQueueTier } from '../drive/queue-tier.js';
import {
  foldRouteDecisionWorkClasses, foldSpendCalls,
  readLedgerTail, tailTruncated,
  ROUTER_MARKET_LEDGER_RELATIVE,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  ROUTER_SPEND_LEDGER_RELATIVE,
  type JobSpendCalls, type LedgerReadState, type LedgerTailRead,
} from '../router/outcomes.js';
import {
  firstLedgerString, isPlainRecord, LEDGER_JOB_KEYS,
  LEDGER_LANE_KEYS, parseLedgerTs,
} from './loop.js';
import { REWARD_JOB_ID_PATTERN, REWARD_POOL_PATTERN, REWARD_REPO_PATTERN } from './reward-signal.js';
import {
  metricsFile, readTelemetry, recordEvent,
  type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

/** Batch session wrappers carry aggregate telemetry. Members have their own job ids. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
const TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'recordedAt', 'updatedAt'] as const;
const WALL_S_KEYS = ['wall_s'] as const;

const MAX_EPOCH_MS = 8_640_000_000_000_000;

/** First parseable ISO or epoch-millisecond stamp among the given aliases. */
function timestampOf(row: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'number' && value > 0 && value <= MAX_EPOCH_MS) return value;
    const parsed = parseLedgerTs(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** A nonnegative safe-integer token count, or null when the field is absent or unusable. */
function tokenCount(row: Record<string, unknown>, key: string): number | null {
  const value = row[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value
    : null;
}

/** A lane/pool/arm label on the row; null when absent, 'unknown' or off-pattern. */
function laneOf(row: Record<string, unknown>): string | null {
  for (const key of LEDGER_LANE_KEYS) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const lane = value.trim();
    if (lane.toLowerCase() !== 'unknown' && REWARD_POOL_PATTERN.test(lane)) return lane;
  }
  return null;
}

/** A recorded model label on the row; null when absent or oversized. */
function modelOf(row: Record<string, unknown>): string | null {
  const value = row['model'];
  if (typeof value !== 'string') return null;
  const model = value.trim();
  return model === '' || model.length > 500 ? null : model;
}

/** A pattern-valid repo label on the row, lowercased; null otherwise. */
function repoOf(row: Record<string, unknown>): string | null {
  const value = firstLedgerString(row, ['repo']);
  return value !== null && REWARD_REPO_PATTERN.test(value) ? value.toLowerCase() : null;
}

/**
 * The dispatch's recorded queue tier — the resourcing strategy the launch
 * chose for the job (frontier/work/mid/fast, dispatchd's TIERS). Launch,
 * enqueue and batch_claim rows carry it; finish and launch_failed rows do
 * not, so the per-job single-observed fallback in `attribution` supplies it.
 * Off-vocabulary or absent values stay absent — a recorded tier is the only
 * strategy evidence the jobs ledger holds.
 */
function strategyOf(row: Record<string, unknown>): string | null {
  const value = row['tier'];
  if (typeof value !== 'string') return null;
  const tier = value.trim();
  return isQueueTier(tier) ? tier : null;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/**
 * The finish row's empty-failure class, mirroring dispatchd's
 * `classify_empty` and outcome-learning's `ledgerEmptyFailureKind`: the
 * recorded `empty_class` wins when it carries the closed vocabulary;
 * rows written before the field existed re-derive it from the same
 * `exit_code`/`pool_error` evidence — a pool error or nonzero exit is
 * `error`, a clean zero exit is the healthy `no_diff` no-op, and
 * anything else is `unknown`. Null when `empty` is not the explicit
 * true — absent, false and null are unmeasured or non-empty.
 */
function emptyFailureKind(row: Record<string, unknown>): 'error' | 'no_diff' | 'unknown' | null {
  if (row['empty'] !== true) return null;
  const recorded = row['empty_class'];
  if (recorded === 'error' || recorded === 'no_diff' || recorded === 'unknown') return recorded;
  const exitCode = row['exit_code'];
  const exitIsInt = typeof exitCode === 'number' && Number.isInteger(exitCode);
  if (row['pool_error'] || (exitIsInt && exitCode !== 0)) return 'error';
  if (exitIsInt && exitCode === 0) return 'no_diff';
  return 'unknown';
}

/** The session.ended outcome the finish row's own evidence supports. */
function finishOutcome(row: Record<string, unknown>): 'success' | 'failure' | 'abandoned' {
  const exitCode = row['exit_code'];
  const exitIsInt = typeof exitCode === 'number' && Number.isInteger(exitCode);
  const emptyKind = emptyFailureKind(row);
  // A launch timeout (exit 124) and an empty finish with no recorded
  // verdict are sessions that ended without an outcome — 'abandoned',
  // never a guessed success or failure.
  if (exitIsInt && exitCode === 124) return 'abandoned';
  if (emptyKind === 'unknown') return 'abandoned';
  if ((exitIsInt && exitCode !== 0) || emptyKind === 'error'
    || nonEmpty(row['failure_reason']) || nonEmpty(row['failure_class'])) return 'failure';
  return 'success';
}

export type SessionLifecycleCandidate =
  | { kind: 'session.started'; sessionId: string; agent: string; model?: string; repo?: string; taskType?: string; strategy?: string; ts: string }
  | { kind: 'session.ended'; sessionId: string; agent: string; model?: string; repo?: string; taskType?: string; strategy?: string; ts: string; outcome: 'success' | 'failure' | 'abandoned'; wallMs: number }
  // One recorded token measure per usage candidate: the honest split, or
  // the total-only reading lanes like Codex record. Never both.
  | { kind: 'usage'; sessionId: string; agent: string; model?: string; repo?: string; taskType?: string; strategy?: string; ts: string; inputTokens: number; outputTokens: number; totalTokens?: never; cachedTokens?: number; costUsd?: number }
  | { kind: 'usage'; sessionId: string; agent: string; model?: string; repo?: string; taskType?: string; strategy?: string; ts: string; totalTokens: number; inputTokens?: never; outputTokens?: never; cachedTokens?: number; costUsd?: number };

interface PendingCandidate { seq: number; candidate: SessionLifecycleCandidate }

interface JobAccum {
  lanes: Set<string>;
  models: Set<string>;
  repos: Set<string>;
  /** Recorded queue tiers across the job's rows — the strategy evidence. */
  tiers: Set<string>;
  /** Parseable launch timestamps (ms), for the wallMs fallback. */
  launchMs: number[];
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Fold jobs.jsonl text into session.started/session.ended/usage
 * candidates — one started row per recorded launch, one ended row per
 * finish whose wall time is derivable, one ended row per launch_failed
 * whose launch→failure stamp delta is derivable, and one usage row per
 * finish carrying the honest input/output token split. Pure; never
 * throws. Future-dated and undated rows contribute nothing; rows the
 * dialect does not recognize are skipped, never guessed. `taskType`
 * stays unset here — the jobs ledger records none; the sync stamps it
 * from the work-market route_decision tail after this fold.
 */
export function foldJobsLedgerSessionLifecycle(
  text: string, nowMs: number,
): { candidates: SessionLifecycleCandidate[]; launches: number; finishes: number; launchFailures: number } {
  const jobs = new Map<string, JobAccum>();
  const pending: PendingCandidate[] = [];
  let seq = 0;
  let launches = 0;
  let finishes = 0;
  let launchFailures = 0;
  const accum = (id: string): JobAccum => {
    let acc = jobs.get(id);
    if (!acc) {
      acc = { lanes: new Set(), models: new Set(), repos: new Set(), tiers: new Set(), launchMs: [] };
      jobs.set(id, acc);
    }
    return acc;
  };
  const attribution = (row: Record<string, unknown>, acc: JobAccum) => {
    const lane = laneOf(row) ?? (acc.lanes.size === 1 ? [...acc.lanes][0]! : null);
    const model = modelOf(row) ?? (acc.models.size === 1 ? [...acc.models][0]! : null);
    const repo = repoOf(row) ?? (acc.repos.size === 1 ? [...acc.repos][0]! : null);
    const strategy = strategyOf(row) ?? (acc.tiers.size === 1 ? [...acc.tiers][0]! : null);
    return {
      agent: lane ?? 'unknown',
      ...(model !== null ? { model } : {}),
      ...(repo !== null ? { repo } : {}),
      ...(strategy !== null ? { strategy } : {}),
    };
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isPlainRecord(parsed)) continue;
      row = parsed;
    } catch { continue; }
    if (row['launched'] === false || isNodePoolLedgerRow(row)) continue;
    const id = firstLedgerString(row, LEDGER_JOB_KEYS);
    if (id === null || !REWARD_JOB_ID_PATTERN.test(id) || id.startsWith(BATCH_SESSION_PREFIX)) continue;
    // Positive batch_size marks the shared session wrapper even when the
    // id spelling drifts from the prefix convention.
    const batchSize = row['batch_size'];
    if (typeof batchSize === 'number' && Number.isInteger(batchSize) && batchSize > 0) continue;
    const acc = accum(id);
    const lane = laneOf(row);
    if (lane !== null) acc.lanes.add(lane);
    const model = modelOf(row);
    if (model !== null) acc.models.add(model);
    const repo = repoOf(row);
    if (repo !== null) acc.repos.add(repo);
    const strategy = strategyOf(row);
    if (strategy !== null) acc.tiers.add(strategy);
    const event = ledgerEventName(row);
    const at = timestampOf(row, TS_KEYS);
    if (at === null || at > nowMs) continue;
    const base = { sessionId: id, ...attribution(row, acc), ts: iso(at) };
    if (event === 'launch') {
      launches++;
      acc.launchMs.push(at);
      pending.push({ seq: seq++, candidate: { ...base, kind: 'session.started' } });
      continue;
    }
    if (event === 'launch_failed') {
      launchFailures++;
      // The receipt records no wall_s — the honest wall is the
      // launch→failure stamp delta, the same fallback finish applies.
      // No prior in-window launch means the attempt's start is
      // unrecorded, so no ended row rather than a fabricated wall.
      const prior = acc.launchMs.filter(ms => ms <= at).at(-1);
      if (prior !== undefined && at >= prior) {
        pending.push({
          seq: seq++,
          candidate: { ...base, kind: 'session.ended', outcome: 'abandoned', wallMs: at - prior },
        });
      }
      continue;
    }
    if (event !== 'finish') continue;
    finishes++;
    // wallMs: the dispatcher's own wall_s first, then the honest
    // launch→finish stamp delta; neither means no ended row.
    let wallMs: number | null = null;
    for (const key of WALL_S_KEYS) {
      const seconds = tokenCount(row, key);
      if (seconds !== null) { wallMs = seconds * 1000; break; }
    }
    if (wallMs === null) {
      const prior = acc.launchMs.filter(ms => ms <= at).at(-1);
      if (prior !== undefined && at >= prior) wallMs = at - prior;
    }
    if (wallMs !== null) {
      pending.push({
        seq: seq++,
        candidate: { ...base, kind: 'session.ended', outcome: finishOutcome(row), wallMs },
      });
    }
    const inputTokens = tokenCount(row, 'tokens_in');
    const outputTokens = tokenCount(row, 'tokens_out');
    const cached = tokenCount(row, 'tokens_cache_read');
    if (inputTokens !== null && outputTokens !== null) {
      pending.push({
        seq: seq++,
        candidate: {
          ...base, kind: 'usage', inputTokens, outputTokens,
          ...(cached !== null ? { cachedTokens: cached } : {}),
        },
      });
    } else {
      // No honest split: the recorded total is the only measure — emit it
      // as totalTokens rather than nothing (or a fabricated split).
      const totalTokens = tokenCount(row, 'tokens_total');
      if (totalTokens !== null) {
        pending.push({
          seq: seq++,
          candidate: {
            ...base, kind: 'usage', totalTokens,
            ...(cached !== null ? { cachedTokens: cached } : {}),
          },
        });
      }
    }
  }
  pending.sort((a, b) => a.seq - b.seq);
  return { candidates: pending.map(p => p.candidate), launches, finishes, launchFailures };
}

/**
 * Join api-spend call costs onto usage candidates as `costUsd`, one
 * attempt window per usage row. A job's usage rows are its token-measured
 * finishes in ledger order; each row's window is
 * (previous usage finish, this finish] so every dated call lands in
 * exactly one window — the per-attempt split is what makes the join
 * safe under first-write-wins, where a job-total stamped on each row
 * would be counted once per attempt by the scoring rollup. Spend made
 * while a finish recorded no token split still lands — it falls inside
 * the next usage row's window — and only calls after the job's last
 * usage finish sit outside every window, attributing to no row and
 * poisoning nothing.
 *
 * A poisoned job (foldSpendCalls could not price or date every receipt)
 * and a job with no spend entry report no costUsd — the ledger records
 * no dollar cost of its own (`acus` are not dollars, `cost` is always
 * null), so absent evidence stays absent rather than zero. A window
 * with no calls reports costUsd 0: measured empty spend, not unknown.
 * Call costs already include collector estimates, matching
 * foldSpendCosts. Never throws; non-usage candidates pass through.
 */
export function attachSpendCosts(
  candidates: readonly SessionLifecycleCandidate[],
  spend: ReadonlyMap<string, JobSpendCalls>,
): SessionLifecycleCandidate[] {
  const usageByJob = new Map<string, { index: number; ms: number }[]>();
  candidates.forEach((candidate, index) => {
    if (candidate.kind !== 'usage') return;
    const ms = Date.parse(candidate.ts);
    if (!Number.isFinite(ms)) return;
    const rows = usageByJob.get(candidate.sessionId) ?? [];
    rows.push({ index, ms });
    usageByJob.set(candidate.sessionId, rows);
  });
  if (usageByJob.size === 0) return [...candidates];
  const patches = new Map<number, number>();
  for (const [job, rows] of usageByJob) {
    const entry = spend.get(job);
    if (entry === undefined || entry.poisoned) continue;
    for (let i = 0; i < rows.length; i++) {
      const lo = i === 0 ? -Infinity : rows[i - 1]!.ms;
      const hi = rows[i]!.ms;
      let sum = 0;
      for (const call of entry.calls) {
        if (call.ms > lo && call.ms <= hi) sum += call.cost;
      }
      if (Number.isFinite(sum)) patches.set(rows[i]!.index, sum);
    }
  }
  if (patches.size === 0) return [...candidates];
  return candidates.map((candidate, index) => {
    const costUsd = patches.get(index);
    return costUsd === undefined || candidate.kind !== 'usage'
      ? candidate
      : { ...candidate, costUsd };
  });
}

export interface SessionLifecycleSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as router outcomes). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  /** Injected api-spend tail text; skips that read when set. */
  spendText?: string;
  /** Injected work-market tail text; skips that read when set. */
  marketText?: string;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface SessionLifecycleSyncResult {
  /** Health of the jobs-ledger tail; only 'read' can produce rows. */
  state: LedgerReadState | 'error' | 'telemetry-unreadable';
  jobsPath: string;
  /** Health of the api-spend tail behind usage.costUsd joins. */
  spendState: LedgerReadState | 'not-read';
  /** Health of the work-market tail behind taskType joins; 'not-read' when the jobs tail never reached it. */
  marketState: LedgerReadState | 'not-read';
  /** True when the work-market tail dropped older bytes — a job's newest decision may sit outside it. */
  marketTruncated: boolean;
  /** True when the jobs tail dropped older bytes — some sessions may be out of window. */
  truncated: boolean;
  /** Recorded launch rows folded into session.started candidates. */
  launches: number;
  /** Recorded finish rows folded (ended and/or usage candidates). */
  finishes: number;
  /** Recorded launch_failed rows folded into session.ended 'abandoned' candidates. */
  launchFailures: number;
  /** Candidates the fold produced before dedup. */
  candidates: number;
  /** Candidates already present in the telemetry journal — never reconsidered. */
  skippedRecorded: number;
  recorded: number;
  /** Candidates recordEvent refused (contract or secret-shape violations). */
  invalid: number;
  /** Telemetry journal path written to. */
  path: string;
}

function emptyResult(
  state: SessionLifecycleSyncResult['state'], jobsPath: string, path: string,
): SessionLifecycleSyncResult {
  return {
    state, jobsPath, truncated: false, spendState: 'not-read', marketState: 'not-read',
    marketTruncated: false, launches: 0, finishes: 0, launchFailures: 0,
    candidates: 0, skippedRecorded: 0, recorded: 0, invalid: 0, path,
  };
}

/**
 * The dedup key for first-write-wins: kind, session and timestamp. `ts`
 * is the canonical ISO recordEvent stores, so a replayed fold of the
 * same ledger row resolves to the same key. `recordEvent` mints fresh
 * row ids, so content — not id — is what makes a replay a no-op.
 */
function dedupKey(kind: string, sessionId: string, ts: string): string {
  return `${kind}|${sessionId}|${ts}`;
}

function existingKeys(events: readonly TelemetryEvent[]): Set<string> {
  const keys = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'session.started' && e.kind !== 'session.ended' && e.kind !== 'usage') continue;
    keys.add(dedupKey(e.kind, e.sessionId, e.ts));
  }
  return keys;
}

async function tailOrInjected(
  injected: string | undefined, path: string,
): Promise<LedgerTailRead> {
  if (injected !== undefined) return { state: 'read', text: injected, truncated: false };
  return readLedgerTail(path);
}

/**
 * Refresh the telemetry session channel from the fleet jobs ledger.
 * Runs inside the daemon's session-telemetry-sync off-tick job; safe to
 * call any time. Never throws: ledger problems come back as `state`, an
 * unreadable telemetry journal as `state: 'telemetry-unreadable'` with
 * no writes (dedup is impossible, so appending could double-count), and
 * per-event write failures as `invalid`.
 */
export async function syncSessionLifecycleTelemetry(
  opts: SessionLifecycleSyncOptions = {},
): Promise<SessionLifecycleSyncResult> {
  const nowDate = (opts.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const path = metricsFile();
  try {
    const jobs = await tailOrInjected(opts.jobsText, jobsPath);
    if (jobs.state !== 'read') return emptyResult(jobs.state, jobsPath, path);
    if (opts.signal?.aborted) {
      return { ...emptyResult('read', jobsPath, path), truncated: jobs.truncated };
    }

    // First-write-wins needs the journal's existing keys. An unreadable or
    // oversized journal means dedup cannot be proven — fail closed rather
    // than risk double-counting sessions.
    let seen: Set<string>;
    try {
      seen = existingKeys(readTelemetry());
    } catch {
      return { ...emptyResult('read', jobsPath, path), state: 'telemetry-unreadable', truncated: jobs.truncated };
    }

    // The jobs ledger records no dollar cost, so usage.costUsd joins the
    // dispatch collector's api-spend receipts instead — per-attempt
    // windows via attachSpendCosts. A truncated spend tail withholds every
    // cost (a cut window cannot prove a job's calls are complete), the
    // same rule the reward feed applies.
    const spend = await tailOrInjected(opts.spendText, join(runsDir, ROUTER_SPEND_LEDGER_RELATIVE));
    const spendCalls = spend.state === 'read' && !spend.truncated
      ? foldSpendCalls(spend.text, nowMs)
      : undefined;

    // jobs.jsonl records no task type, so taskType joins the market's own
    // classification instead: each job's newest route_decision work_class
    // in the work-market tail, under the same latest-decision fold (and
    // observation-time bound) the router-outcome report applies. An
    // unreadable or absent market ledger withholds every taskType — the
    // rows still record, just unclassified.
    const market = await tailOrInjected(opts.marketText, join(runsDir, ROUTER_MARKET_LEDGER_RELATIVE));
    const workClasses = market.state === 'read'
      ? foldRouteDecisionWorkClasses(market.text, nowMs / 1000)
      : new Map<string, string>();

    const { candidates, launches, finishes, launchFailures } = foldJobsLedgerSessionLifecycle(jobs.text, nowMs);
    const attributed = spendCalls === undefined ? candidates : attachSpendCosts(candidates, spendCalls);
    const classified = workClasses.size === 0 ? attributed : attributed.map((candidate) => {
      const taskType = workClasses.get(candidate.sessionId);
      return taskType === undefined ? candidate : { ...candidate, taskType };
    });
    const result: SessionLifecycleSyncResult = {
      ...emptyResult('read', jobsPath, path),
      spendState: spend.state,
      marketState: market.state,
      marketTruncated: tailTruncated(market),
      truncated: jobs.truncated, launches, finishes, launchFailures, candidates: attributed.length,
    };
    for (const candidate of classified) {
      if (opts.signal?.aborted) break;
      const key = dedupKey(candidate.kind, candidate.sessionId, candidate.ts);
      if (seen.has(key)) {
        result.skippedRecorded++;
        continue;
      }
      const attribution = {
        sessionId: candidate.sessionId,
        agent: candidate.agent,
        ...(candidate.model !== undefined ? { model: candidate.model } : {}),
        ...(candidate.repo !== undefined ? { repo: candidate.repo } : {}),
        ...(candidate.taskType !== undefined ? { taskType: candidate.taskType } : {}),
        ...(candidate.strategy !== undefined ? { strategy: candidate.strategy } : {}),
        ts: candidate.ts,
      };
      // The kind literal must narrow per branch for TelemetryInput's
      // discriminated union.
      const input: TelemetryInput = candidate.kind === 'session.started'
        ? { ...attribution, kind: 'session.started' }
        : candidate.kind === 'session.ended'
          ? { ...attribution, kind: 'session.ended', outcome: candidate.outcome, wallMs: candidate.wallMs }
          : candidate.totalTokens !== undefined
            ? {
              ...attribution, kind: 'usage', totalTokens: candidate.totalTokens,
              ...(candidate.cachedTokens !== undefined ? { cachedTokens: candidate.cachedTokens } : {}),
              ...(candidate.costUsd !== undefined ? { costUsd: candidate.costUsd } : {}),
            }
            : {
              ...attribution, kind: 'usage',
              inputTokens: candidate.inputTokens, outputTokens: candidate.outputTokens,
              ...(candidate.cachedTokens !== undefined ? { cachedTokens: candidate.cachedTokens } : {}),
              ...(candidate.costUsd !== undefined ? { costUsd: candidate.costUsd } : {}),
            };
      try {
        recordEvent(input);
        seen.add(key);
        result.recorded++;
      } catch {
        result.invalid++;
      }
    }
    return result;
  } catch {
    return emptyResult('error', jobsPath, path);
  }
}
