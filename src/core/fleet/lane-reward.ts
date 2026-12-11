/**
 * lane-reward.ts — per-lane one-ask reward rollup over a host metrics jobs
 * ledger (`~/.ashlr-runs/metrics/jobs.jsonl` by default). Every job folds
 * into one attempt scored by {@link inspectOneAskReward} at uniform weight 1.
 * The ledger is append-only, so the read covers its newest bounded tail —
 * the same window every other jobs-ledger reader uses — never the stale head.
 * Observation only: never writes, never routes, never releases merge credit.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadProposal } from '../inbox/store.js';
import { LEDGER_URL_KEYS } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import type { Proposal } from '../types.js';
import { prKeyOf } from './eval-report.js';
import { inspectOneAskReward, type OneAskReward } from './one-ask-reward.js';
import { isNodePoolLedgerRow, ledgerEventTs } from './jobs-ledger-dialect.js';

const LANE_REWARD_SCHEMA = 'fleet.lane-reward.v1' as const;
/** Uniform caller weight: every recorded attempt counts the same. */
const LANE_REWARD_WEIGHT = 1;

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$/, LANE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LAUNCH_EVENTS = new Set(['launch', 'launched', 'start', 'started']),
  FINISH_EVENTS = new Set(['finish', 'finished', 'complete', 'completed']),
  PUBLISH_EVENTS = new Set(['publish', 'published']),
  OUTCOME_EVENTS = new Set(['outcome', 'result', 'resolved', 'resolution']),
  TERMINAL_PHASES = new Set(['MERGED', 'CLOSED']);

export interface LaneRewardLane {
  lane: string; attempts: number; scored: number; unscored: number;
  meanReward: number | null; // mean rewardPerToken over scored attempts
  outcomes: { published: number; stable: number; reverted: number };
  reasons: Record<string, number>; // unscored attempts by reason
  /** Attempts whose finish rows carried a valid token count (cost coverage). */
  measured: number;
  /** Total tokens spent by measured attempts — failed attempts still cost. */
  tokensMeasured: number;
  /** Verified results: attempts scored 'stable' (merged + no adverse post-merge evidence). */
  verifiedResults: number;
  /** tokensMeasured ÷ verifiedResults; null = unknown (no verified results or no measured tokens). */
  tokensPerVerifiedResult: number | null;
}
export interface LaneRewardV1 {
  schema: typeof LANE_REWARD_SCHEMA; readOnly: true; generatedAt: string; source: 'healthy' | 'missing' | 'degraded';
  /** true when the ledger exceeded the bounded tail window; counts cover recent rows only. */
  truncated: boolean;
  weight: number; attempts: number; scored: number; unscored: number;
  meanReward: number | null; lanes: LaneRewardLane[];
  /** Fleet-wide measured spend in ledger token units (across every lane). */
  tokensMeasured: number;
  /** Fleet-wide verified results (stable merges). */
  verifiedResults: number;
  /** Fleet-wide tokens ÷ verified results; null = unknown. */
  tokensPerVerifiedResult: number | null;
}
/** What a jobsText dep may return: raw ledger text, or text plus its tail-window flag. */
export interface LaneRewardLedgerRead { text: string; truncated: boolean }
export interface LaneRewardDeps {
  jobsText(path: string): Promise<string | LaneRewardLedgerRead | null>; // null = unreadable
  proposal(id: string): Proposal | null; // trusted inbox lookup (loadProposal)
  score(input: Parameters<typeof inspectOneAskReward>[0]): OneAskReward; // the inspector
  nowMs(): number;
}

export const defaultLaneRewardDeps: LaneRewardDeps = {
  async jobsText(path) {
    const tail = await readLedgerTail(path);
    return tail.state === 'read' ? { text: tail.text, truncated: tail.truncated } : null;
  },
  proposal: loadProposal,
  score: inspectOneAskReward,
  nowMs: Date.now,
};

export interface LaneRewardAttempt {
  lane: string | null; tokens: number | null;
  published: boolean; outcome: 'merged' | 'closed' | null; outcomeTsMs: number;
  /** Set when terminal receipts disagree at the latest recorded outcome time. */
  outcomeDisputed?: true;
}

type Row = Record<string, unknown>;
const asRow = (v: unknown): Row | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : null);
const pickString = (row: Row, ...names: string[]): string | null => {
  for (const name of names) {
    const value = row[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  } return null;
};
const boundedId = (value: string | null, re: RegExp): string | null =>
  value !== null && re.test(value) ? value : null;
const jobOf = (row: Row): string | null => boundedId(pickString(row, 'job', 'job_id', 'jobId', 'id'), JOB_ID);
const laneOf = (row: Row): string | null => {
  for (const key of ['lane', 'pool', 'arm']) {
    const lane = boundedId(pickString(row, key), LANE_ID);
    if (lane !== null && lane.toLowerCase() !== 'unknown') return lane;
  }
  return null;
};
function prKeysOf(row: Row): Set<string> {
  const keys = new Set<string>();
  for (const field of LEDGER_URL_KEYS) {
    const url = pickString(row, field);
    if (url !== null) keys.add(prKeyOf(url)?.key ?? url);
  }
  return keys;
}
const eventOf = (row: Row): string => (pickString(row, 'event', 'type', 'kind') ?? '').toLowerCase();
function phaseOf(row: Row, event: string): string {
  let published = false;
  for (const key of ['state', 'outcome', 'status', 'phase', 'result', 'conclusion']) {
    const phase = pickString(row, key)?.toUpperCase();
    if (phase === undefined) continue;
    if (TERMINAL_PHASES.has(phase)) return phase;
    published ||= phase === 'PUBLISHED';
  }
  const eventPhase = event.toUpperCase();
  if (TERMINAL_PHASES.has(eventPhase)) return eventPhase;
  return published ? 'PUBLISHED' : '';
}
const tokensOf = (row: Row): number | null => {
  const value = row['tokens_total'] ?? row['tokens'] ?? row['total_tokens'];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null;
};

/** Fold a jobs ledger into attempts; malformed lines are counted, never thrown. */
export function foldLaneRewardAttempts(text: string, asOfMs = Infinity): { attempts: Map<string, LaneRewardAttempt>; dropped: number } {
  const rows: { row: Row; job: string | null; event: string; phase: string; receiptAt: number | null; outcomeAt: number | null; prKeys: Set<string> }[] = [];
  let dropped = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    let row: Row | null;
    try { row = asRow(JSON.parse(line)); } catch { dropped++; continue; }
    if (!row) { dropped++; continue; }
    const job = jobOf(row);
    if (row.launched === false || job?.startsWith('RQ-BATCH-') || isNodePoolLedgerRow(row)) continue;
    const event = eventOf(row);
    const phase = phaseOf(row, event);
    const receiptAt = ledgerEventTs(row, null);
    const outcomeAt = TERMINAL_PHASES.has(phase) ? ledgerEventTs(row, phase) : null;
    if ((receiptAt !== null && receiptAt > asOfMs) || (outcomeAt !== null && outcomeAt > asOfMs)) continue;
    rows.push({ row, job, event, phase, receiptAt, outcomeAt, prKeys: prKeysOf(row) });
  }
  // URL-only rows can resolve only against a unique recorded job.
  const jobByPr = new Map<string, string | null>();
  for (const { prKeys, job } of rows) {
    if (job === null) continue;
    for (const prKey of prKeys) {
      const previous = jobByPr.get(prKey);
      if (previous === undefined) jobByPr.set(prKey, job);
      else if (previous !== job) jobByPr.set(prKey, null);
    }
  }
  const attempts = new Map<string, LaneRewardAttempt>();
  const batchClaimLanes = new Map<string, string>();
  const usageTimes = new Map<string, number>();
  const datedOutcomes = new Set<string>();
  for (const { row, job: explicitJob, event, phase, receiptAt, outcomeAt, prKeys } of rows) {
    const launch = LAUNCH_EVENTS.has(event), finish = FINISH_EVENTS.has(event);
    const batchClaim = event === 'batch_claim';
    if (!batchClaim && !launch && !finish && !PUBLISH_EVENTS.has(event) && phase !== 'PUBLISHED' &&
        !OUTCOME_EVENTS.has(event) && !TERMINAL_PHASES.has(phase)) continue;
    const prKey = prKeys.size === 1 ? prKeys.values().next().value : undefined;
    const job = explicitJob ?? (prKey === undefined ? null : jobByPr.get(prKey) ?? null);
    if (job === null) continue;
    const attempt = attempts.get(job) ??
      { lane: null, tokens: null, published: false, outcome: null, outcomeTsMs: -1 };
    const lane = laneOf(row);
    if (batchClaim) {
      if (lane !== null) batchClaimLanes.set(job, lane);
    } else {
      attempt.lane = lane ?? attempt.lane;
    }
    if (finish) {
      const tokens = tokensOf(row);
      const previousAt = usageTimes.get(job);
      if (tokens !== null) {
        if (receiptAt !== null && (previousAt === undefined || receiptAt > previousAt)) {
          usageTimes.set(job, receiptAt);
          attempt.tokens = tokens;
        } else if (previousAt === undefined) {
          attempt.tokens = tokens;
        } else if (receiptAt === previousAt && tokens !== attempt.tokens) {
          attempt.tokens = null;
        }
      }
    }
    attempt.published ||= PUBLISH_EVENTS.has(event) || phase === 'PUBLISHED' || prKeys.size > 0;
    if (TERMINAL_PHASES.has(phase)) {
      const outcome = phase === 'MERGED' ? 'merged' : 'closed';
      if (!datedOutcomes.has(job) || (outcomeAt !== null && outcomeAt > attempt.outcomeTsMs)) {
        attempt.outcome = outcome;
        attempt.outcomeTsMs = outcomeAt ?? 0;
        delete attempt.outcomeDisputed;
        if (outcomeAt !== null) datedOutcomes.add(job);
      } else if (outcomeAt === attempt.outcomeTsMs && outcome !== attempt.outcome) {
        attempt.outcome = null;
        attempt.outcomeDisputed = true;
      }
    }
    attempts.set(job, attempt);
  }
  for (const [job, lane] of batchClaimLanes) {
    const attempt = attempts.get(job);
    if (attempt?.lane === null) attempt.lane = lane;
  }
  return { attempts, dropped };
}

type ScoredAttempt =
  | { scored: true; reward: number; outcome: 'published' | 'stable' | 'reverted' }
  | { scored: false; reason: string };

/** Score one folded attempt through the one-ask reward inspector. */
function scoreAttempt(job: string, attempt: LaneRewardAttempt, deps: LaneRewardDeps): ScoredAttempt {
  if (attempt.outcomeDisputed) return { scored: false, reason: 'disputed-outcome' };
  const merged = attempt.outcome === 'merged';
  if (!merged && !attempt.published) {
    return { scored: false, reason: attempt.outcome === 'closed' ? 'publication-unobserved' : 'unresolved' };
  }
  const tokens = attempt.tokens;
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens <= 0)
    return { scored: false, reason: 'invalid-usage' };
  const input = { tokens, weight: LANE_REWARD_WEIGHT, nowMs: deps.nowMs() };
  let result: OneAskReward;
  if (merged) {
    const proposal = deps.proposal(job);
    if (!proposal) return { scored: false, reason: 'proposal-unavailable' };
    result = deps.score({ ...input, outcome: { kind: 'merged', proposal } });
  } else result = deps.score({ ...input, outcome: { kind: 'published' } });
  return result.state === 'scored'
    ? { scored: true, reward: result.rewardPerToken, outcome: result.outcome }
    : { scored: false, reason: result.reason };
}

/** Read the ledger, score every attempt and aggregate per lane. Never throws. */
export async function readLaneReward(opts: {
  jobsPath?: string;
  deps?: Partial<LaneRewardDeps>;
} = {}): Promise<LaneRewardV1> {
  const deps: LaneRewardDeps = { ...defaultLaneRewardDeps, ...opts.deps };
  const path = resolve(
    opts.jobsPath?.startsWith('~/')
      ? join(homedir(), opts.jobsPath.slice(2))
      : opts.jobsPath ?? join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl'),
  );
  const raw = await deps.jobsText(path);
  const ledger = raw === null ? null
    : typeof raw === 'string' ? { text: raw, truncated: false } : raw;
  const nowMs = deps.nowMs();
  // Pin one observation time across every attempt's window inspection.
  const pinned: LaneRewardDeps = { ...deps, nowMs: () => nowMs };
  const base: LaneRewardV1 = { schema: LANE_REWARD_SCHEMA, readOnly: true,
    generatedAt: new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString(), source: 'healthy',
    truncated: ledger?.truncated ?? false,
    weight: LANE_REWARD_WEIGHT, attempts: 0, scored: 0, unscored: 0, meanReward: null, lanes: [],
    tokensMeasured: 0, verifiedResults: 0, tokensPerVerifiedResult: null };
  if (ledger === null) return { ...base, source: 'missing' };

  const fold = foldLaneRewardAttempts(ledger.text, nowMs);
  const lanes = new Map<string, LaneRewardLane & { rewardSum: number }>();
  let rewardSum = 0;
  for (const [job, attempt] of fold.attempts) {
    const name = attempt.lane ?? 'unattributed';
    const lane = lanes.get(name) ??
      { lane: name, attempts: 0, scored: 0, unscored: 0, meanReward: null,
        outcomes: { published: 0, stable: 0, reverted: 0 }, reasons: {}, rewardSum: 0,
        measured: 0, tokensMeasured: 0, verifiedResults: 0, tokensPerVerifiedResult: null };
    lanes.set(name, lane);
    lane.attempts++;
    base.attempts++;
    // Cost accounting: every measured attempt spends tokens, whatever its outcome.
    if (attempt.tokens !== null) {
      lane.measured++;
      lane.tokensMeasured += attempt.tokens;
      base.tokensMeasured += attempt.tokens;
    }
    const result = scoreAttempt(job, attempt, pinned);
    if (result.scored) {
      lane.scored++;
      lane.outcomes[result.outcome]++;
      lane.rewardSum += result.reward;
      rewardSum += result.reward;
      base.scored++;
      if (result.outcome === 'stable') {
        lane.verifiedResults++;
        base.verifiedResults++;
      }
    } else {
      lane.unscored++;
      lane.reasons[result.reason] = (lane.reasons[result.reason] ?? 0) + 1;
      base.unscored++;
    }
  }
  base.lanes = [...lanes.values()]
    .map(({ rewardSum: sum, ...lane }) => ({
      ...lane,
      meanReward: lane.scored > 0 ? sum / lane.scored : null,
      // 'stable' requires a measured token count, so verifiedResults > 0
      // already implies tokensMeasured > 0; null marks "no verified results".
      tokensPerVerifiedResult: lane.verifiedResults > 0
        ? lane.tokensMeasured / lane.verifiedResults
        : null,
    }))
    .sort((a, b) => a.lane.localeCompare(b.lane));
  base.meanReward = base.scored > 0 ? rewardSum / base.scored : null;
  base.tokensPerVerifiedResult = base.verifiedResults > 0
    ? base.tokensMeasured / base.verifiedResults
    : null;
  if (fold.dropped > 0) base.source = 'degraded';
  return base;
}
