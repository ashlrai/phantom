/**
 * Outcome learning for the shared fleet pool.
 *
 * The dispatch log is the memory. Each finished job updates a posterior for
 * (resource, model, job type, repo): merge rate, time to merge, usage, and
 * main-breakage rate. The next assignment is a Thompson draw over those
 * posteriors, so a cold resource is still tried, and the draw prefers the
 * cheapest resource that actually ships. Allowance that can be spent before
 * it resets still wins when that resource can finish the job. A critical job
 * is never held for an exhausted or too-thin resource.
 *
 * Nothing here is an operator setting. Thresholds fall out of the counts in
 * the log. This module does not read the home directory, spend, or merge.
 */
import { betaSample, createSeededRng, gammaSample, type BanditRng } from './bandit.js';
import { ledgerAtMs, ledgerEventName, ledgerJobId, ledgerLane, ledgerPhase } from '../fleet/empty-cause.js';
import { isNodePoolLedgerRow, ledgerEventTs, ledgerLifecycleEvent, ledgerOutcomeState, TERMINATION_ROW_EVENT } from '../fleet/jobs-ledger-dialect.js';
import { hasRevertEvidence } from '../fleet/slot-yield.js';
import type { MergeQueueEvidence } from '../router/outcomes.js';

export const OUTCOME_LEARNING_SCHEMA = 'routing.outcome-learning.v1' as const;

/** Three failures is the smallest run that is more than a pair of coincidences. */
const RECURRING_FAILURES = 3;
/**
 * A merge-latency outlier needs this many recorded merges before its mean
 * minutes-to-merge means anything — the same recurring-evidence floor the
 * failure patterns apply to their counts.
 */
const SLOW_MERGE_MIN_MERGES = 3;
/**
 * A cell's mean merge minutes must reach this multiple of its job type's
 * fleet baseline (the merges-weighted mean across the job type's cells)
 * before 'slow-merge' fires — a margin wide enough that ordinary queue
 * and review variance does not queue work, while a cell consistently
 * shipping at a fraction of its peers' pace does.
 */
const SLOW_MERGE_RATIO = 3;

export type ImprovementPattern = 'breakage' | 'revert' | 'dirty' | 'fixup' | 'empty-failure' | 'launch-death' | 'publish-death' | 'pool-cap' | 'provider-wall' | 'empty-cause' | 'review-reject' | 'ci-failure' | 'low-merge' | 'slow-merge';
export type LearnedPriority = 'critical' | 'normal';
export type LearnedAction = 'dispatch' | 'wait' | 'nowhere';

export interface OutcomeCellView {
  resource: string;
  model: string;
  jobType: string;
  repo: string;
  attempts: number;
  /** Attempts counted as failures because the PR sat unmerged past the horizon. Included in `attempts`. */
  censored: number;
  /**
   * Attempts whose merge was recorded as reverted — the merge did not hold.
   * Counted in `attempts` as a failure, never in `merges` or `goodMerges`;
   * only the jobs-ledger dialect produces them — in-ledger revert evidence
   * plus merges the improve/revert-outcomes.jsonl scan ledger stands as
   * reverted through the verdict row's unambiguous PR claim (the dispatch
   * log has no revert signal). Zero when no revert evidence was recorded.
   */
  reverted: number;
  merges: number;
  /** Merges that did not break main. This is what routing treats as success. */
  goodMerges: number;
  breakages: number;
  /**
   * Attempts with recorded dirty evidence: the dispatch log's exclusive
   * `dirty` outcome state, plus jobs-ledger attempts whose own PR recorded
   * merge-queue conflicts, recuts or a conflict block (`mergeDirty`).
   */
  dirty: number;
  /**
   * Attempts with recorded fix-up evidence: the dispatch log's exclusive
   * `fixup` outcome state, plus jobs-ledger attempts whose own PR recorded
   * required-check failures or failed retries (`mergeFixup`).
   */
  fixups: number;
  /**
   * Attempts whose jobs-ledger finish recorded `empty: true` with an
   * infrastructure failure class — dispatchd's `classify_empty` verdict
   * `error` (a pool error or a nonzero exit), re-derived from the row's own
   * `exit_code`/`pool_error` when `empty_class` predates the field. The run
   * produced nothing publishable and still spent its recorded usage, so the
   * attempt is a named dead finish rather than an unexplained `closed`.
   * `no_diff` finishes are healthy no-ops and `unknown` finishes are
   * capture gaps — neither counts here, matching the lane penalty's rule
   * that only infra-failed empties are evidence. Jobs-ledger only.
   */
  emptyFailures: number;
  /**
   * Attempts resolved by a `launch_failed`/`launch_terminal` jobs-ledger
   * row — the launch died before a run could produce anything (spawn
   * failure, launcher exit, bounded give-up, or a dead batch session
   * closing its member attempts). Retry-action rows count too: the attempt
   * is dead even when the job requeues as a fresh assign. Batch-member
   * `task_outcome` requeues and reverted closes are not launch deaths.
   * Jobs-ledger only.
   */
  launchDeaths: number;
  /**
   * Attempts resolved by the publish station's own recorded non-PR verdict —
   * the newest publish-shaped row's bounded `class` was `empty`, `archived`,
   * `denied` or an `abort_*` gate abort and no publish row ever recorded
   * `pr`, so the finished work never became a pull request and no
   * reconciler verdict can ever arrive. The attempt keeps its `closed`
   * state and recorded spend while the cell's count names the stage that
   * killed it. `pr`, `unknown` and foreign labels carry no non-PR
   * disposition and leave the attempt open. Jobs-ledger only.
   */
  publishDeaths: number;
  /**
   * Attempts whose recorded empty-tag WHY was `pool_cap` — the fleet's
   * post-hoc triage (`job.empty-tag.v1` rows in
   * metrics/empty-tags.jsonl, folded by the caller through
   * learnFleetOutcomes's optional seventh argument) named the model
   * limit or quota as the cause of the job's empty finish. The tag is
   * per job, so the first recorded empty close consumes it — a
   * relaunch's repeated empties never double-count one tag. Absent,
   * empty or unmatched tag evidence changes nothing: the count stays
   * zero, unknown rather than a guessed cause. Jobs-ledger only.
   */
  poolCaps: number;
  /**
   * Attempts whose recorded empty-tag WHY was a healthy no-op —
   * `already_done` or `no_change_needed`. Evidence beside the failure
   * counts: it names the empty finishes the fleet recorded as work that
   * was never needed, so a low merge rate reads differently when the
   * cell's empties were mostly recorded no-ops. No improvement pattern
   * reads it — a recorded no-op is not a defect to fix. Jobs-ledger
   * only, same join and consume-once rule as `poolCaps`.
   */
  emptyNoops: number;
  /**
   * Attempts whose jobs-ledger reconciler verdict resolved `closed`
   * unmerged while the verdict row's own unambiguously claimed pull
   * request carried a recorded cross-review `reject` verdict stamped
   * at or before the close — the fleet's review-bounce failure: the
   * pull request drew independent rejection and then closed without
   * merging, a named cause the generic `closed` state cannot tell
   * from an operator close. Only the jobs-ledger dialect produces
   * them (the dispatch log carries no review signal), only CLOSED
   * verdicts count — a merge that landed after review iteration is
   * not a failure — and the count stays zero, unknown rather than a
   * guessed cause, when the caller supplies no reject evidence.
   */
  reviewRejects: number;
  /**
   * The recorded reason codes on this cell's review-reject verdicts,
   * counted per code — the reject rows' own closed-vocabulary labels
   * (`incorrect-logic`, `missing-tests`, `out-of-scope`, …) joined
   * through the same unambiguous-claim and causality rules
   * `reviewRejects` follows, tallied per cell, sorted by count
   * descending then code and capped at the top eight; null when no
   * member recorded a usable code list — unknown, never a zeroed
   * tally. Evidence beside `reviewRejects`: it names which review
   * objection keeps recurring so the `review-reject` improvement job
   * can point at the fix family the codes imply. Never the pooled
   * seat score. Jobs-ledger only, same caller-supplied join.
   */
  reviewRejectReasons: { reason: string; count: number }[] | null;
  /**
   * Attempts resolved `closed` while a recorded provider-wall receipt
   * for the job fell inside the attempt's launch era — the jobs
   * ledger's own post-hoc proof a run died on a provider wall: the
   * session-handoff advisory's `rate-limit` verdict (schema
   * `session-failover.v1`) and the autobackoff scanners' hold receipts
   * (a bounded pattern id), the same rows learn/propose.ts re-themes
   * 'capacity'. The scanners write after the run ends, so the fold
   * attributes by attempt era — the receipt's line inside
   * [launch, next launch) — rather than ordering it against the
   * terminal stamp; a relaunch's repeated walls count each dead
   * attempt once, a wall during a merged or reverted attempt is
   * episode evidence and never counts, and a receipt outside every
   * recorded attempt era stays unattributed. Only the jobs-ledger
   * dialect produces them; the count stays zero, unknown rather than
   * a guessed cause, when no wall receipt was recorded.
   */
  wallDeaths: number;
  /**
   * The newest in-era provider-wall receipt's cause label per walled
   * attempt — the advisory's `rate-limit` trigger or a hold's bounded
   * pattern id, the producers' own words — tallied per cell, sorted by
   * count descending then label and capped at the top eight; null
   * when no member recorded a wall. Evidence beside `wallDeaths`: it
   * names which wall kept killing the cell's attempts — a usage-limit
   * hold and an auth failure need different fixes. Never the pooled
   * seat score.
   */
  wallCauses: { cause: string; count: number }[] | null;
  /**
   * The finish row's recorded `failure_reason` labels on this cell's
   * empty closes, counted per recorded cause — dispatchd's
   * `classify_empty_failure` verdict (contrib/mac/launch_precheck.py)
   * naming why an empty finish produced nothing: `launch_timeout`,
   * the `provider_*` family (rate limit, usage limit, credits
   * exhausted, model capacity, authentication, generic provider
   * error), `sandbox_denied`, `tool_missing`, the residual
   * `agent_exit_nonzero` bucket and the `exit_status_missing`
   * capture gap. Only bounded identifier labels join — malformed or
   * foreign values are skipped, never recorded raw — and each empty
   * close contributes its own row's label, so a relaunch's repeated
   * empties count every recorded cause honestly (unlike the per-job
   * post-hoc WHY tag). Sorted by count descending then label and
   * capped at the top eight; null when no member recorded a cause —
   * unknown, never a zeroed tally. This is evidence beside the
   * class-derived counts: `exit_status_missing` and provider causes
   * ride `empty_class: 'unknown'` finishes the `emptyFailures` count
   * deliberately skips, so recurring capture gaps and provider walls
   * surface here that no other count can name. It feeds the
   * `empty-cause` improvement pattern through the cell's dominant
   * recorded cause and never the pooled seat score.
   */
  failureReasons: { reason: string; count: number }[] | null;
  usage: number;
  /**
   * Sum of the measured usage readings in the dispatch log's allowance unit
   * (the `usage=` field, roughly 0.04-1.2 per job). Jobs-ledger
   * `tokens_total` readings are a different unit and never land here, and
   * neither do the imputed charges reconcileUsage and the censor add for
   * attempts that carried no reading.
   */
  usageAllowance: number;
  /** Attempts that contributed a measured allowance-unit usage reading. */
  usageAllowanceKnown: number;
  mergeRate: number;
  goodMergeRate: number;
  breakageRate: number;
  dirtyRate: number;
  fixupRate: number;
  /** emptyFailures over attempts; 0 when no attempt recorded one. */
  emptyFailureRate: number;
  /** launchDeaths over attempts; 0 when no attempt recorded one. */
  launchDeathRate: number;
  /** publishDeaths over attempts; 0 when no attempt recorded one. */
  publishDeathRate: number;
  /** poolCaps over attempts; 0 when no attempt recorded one. */
  poolCapRate: number;
  /** reviewRejects over attempts; 0 when no attempt recorded one. */
  reviewRejectRate: number;
  /** wallDeaths over attempts; 0 when no attempt recorded one. */
  wallDeathRate: number;
  /**
   * Attempts whose verdict row's unambiguously claimed pull request
   * carried a resolved merge-queue CI first-pass verdict — the same
   * `foldMergeEventsCiFirstPass` rule the router outcome fold applies:
   * a recorded check failure reads false, a clean `checks_passed`
   * boundary on uncut evidence reads true, and absent, cut or
   * unproven coverage records nothing. Evidence beside the failure
   * counts, never the pooled seat score. Jobs-ledger only.
   */
  ciFirstPassKnown: number;
  /**
   * Of `ciFirstPassKnown`, the attempts whose pull request's checks
   * passed first try with no recorded failure, retry or recut.
   */
  ciFirstPasses: number;
  /** ciFirstPasses over ciFirstPassKnown; null when no verdict was recorded — unknown stays unknown. */
  ciFirstPassRate: number | null;
  meanUsage: number;
  meanMinutesToMerge: number | null;
}

export interface ImprovementJob {
  id: string;
  repo: string;
  jobType: string;
  pattern: ImprovementPattern;
  resource: string;
  model: string;
  title: string;
  task: string;
  attempts: number;
  rate: number;
}

export interface OutcomeLearningView {
  schema: typeof OUTCOME_LEARNING_SCHEMA;
  finished: number;
  malformed: number;
  cells: OutcomeCellView[];
  improvementJobs: ImprovementJob[];
}

export interface OutcomeLearning {
  readonly finished: number;
  readonly malformed: number;
  readonly cells: readonly OutcomeCellView[];
}

export interface ResourceOffer {
  resource: string;
  model: string;
  /** 0–100. Null means the reading is unknown, not empty. */
  usageLeftPercent: number | null;
  /** ISO instant the current allowance resets. Null means no known reset. */
  resetAt: string | null;
  slots: number;
  exhausted?: boolean;
}

export interface LearnedJob {
  id: string;
  repo: string;
  jobType: string;
  priority: LearnedPriority;
}

/**
 * Censored reward. An assignment with no outcome yet is pending. Once it is
 * older than the horizon it is read as a failed attempt (reward 0, allowance
 * spent) instead of missing data. See docs/router/censored-reward.md.
 */
export interface CensorOptions {
  nowMs: number;
  /** Minutes an unresolved assignment may stay pending. Absent derives it from the log. */
  horizonMinutes?: number;
}

/** The `router` slice of the config that switches censoring on. */
export interface CensorConfig {
  censorUnmerged?: boolean;
  censorHorizonHours?: number;
}

export interface RouteLearningOptions {
  nowMs: number;
  /** Thompson sampling. Absent still explores, so a cold resource can be tried. */
  explore?: boolean;
}

export interface LearnedRoute {
  action: LearnedAction;
  resource: string | null;
  model: string | null;
  explanation: string;
  /** True when the Thompson draw disagreed with the posterior mean. */
  explored: boolean;
  score: number | null;
}

interface Cell extends OutcomeCellView {
  mergeMinutes: number;
  timedMerges: number;
  /** Attempts whose usage was measured or estimated. Internal to the fold; the view reports usage/attempts. */
  usageAttempts: number;
  /**
   * Internal per-label tally behind the published `wallCauses` list —
   * `wallCauses` itself stays null on the cell and publish() renders
   * the sorted, capped view from this map.
   */
  wallCauseCounts: Map<string, number>;
  /**
   * Internal per-label tally behind the published `failureReasons`
   * list — `failureReasons` itself stays null on the cell and
   * publish() renders the sorted, capped view from this map.
   */
  failureReasonCounts: Map<string, number>;
  /**
   * Internal per-code tally behind the published `reviewRejectReasons`
   * list — `reviewRejectReasons` itself stays null on the cell and
   * publish() renders the sorted, capped view from this map.
   */
  reviewRejectReasonCounts: Map<string, number>;
}

interface AssignEvent {
  kind: 'assign';
  job: string;
  resource: string;
  model: string;
  jobType: string;
  repo: string;
  atMs: number;
}

interface OutcomeEvent {
  kind: 'outcome';
  job: string;
  /**
   * 'reverted' is jobs-ledger-only: a merge verdict contradicted by revert
   * evidence recorded at or after it, or an open attempt carrying post-launch
   * revert evidence. It counts as a failed attempt — the merge did not hold —
   * and lands in the cell's `reverted` count.
   */
  state: 'merged' | 'closed' | 'dirty' | 'fixup' | 'reverted';
  /** Measured allowance spent. Null when the outcome carried no usage reading — never zeroed. */
  usage: number | null;
  /**
   * Unit of the usage reading. Absent means the dispatch log's allowance
   * unit; 'tokens' marks jobs-ledger `tokens_total` readings, which run in
   * the thousands and must never feed consumers calibrated to the
   * allowance unit.
   */
  usageUnit?: 'allowance' | 'tokens';
  minutes: number | null;
  breakage: number;
  /**
   * Merge-queue friction the attempt's own PR recorded, joined through the
   * verdict row's unambiguous PR claim against the merge-events fold:
   * `mergeDirty` marks recorded conflict/recut/blocked-on-conflict evidence
   * and `mergeFixup` recorded required-check or retry-failure evidence.
   * Additive like `breakage` — they never replace the attempt's state, so a
   * merged attempt can carry both and still count its merge. Only the
   * jobs-ledger dialect sets them; the dispatch log has no merge-queue
   * signal.
   */
  mergeDirty?: boolean;
  mergeFixup?: boolean;
  /**
   * The attempt's finish recorded `empty: true` classified 'error' — an
   * infrastructure-dead empty diff (pool error or nonzero exit), never a
   * `no_diff` no-op or an `unknown` capture gap. Jobs-ledger only; counted
   * in the cell's `emptyFailures` like the friction flags.
   */
  emptyFailure?: boolean;
  /**
   * The attempt resolved on a `launch_failed`/`launch_terminal` row — the
   * launch died before producing anything. Jobs-ledger only; counted in
   * the cell's `launchDeaths`.
   */
  launchDeath?: boolean;
  /**
   * The attempt resolved on the publish station's recorded non-PR verdict —
   * the newest publish row's bounded class was `empty`, `archived`,
   * `denied` or an `abort_*` gate abort. Jobs-ledger only; counted in the
   * cell's `publishDeaths`.
   */
  publishDeath?: boolean;
  /**
   * The attempt's empty finish carried the fleet's recorded `pool_cap`
   * WHY tag — the post-hoc triage (job.empty-tag.v1 rows) named the model
   * limit or quota, so the empty diff is a quota death rather than an
   * unexplained close. Jobs-ledger only, joined through the
   * caller-supplied empty-tag map; the tag is consumed by the job's first
   * recorded empty close so one tag never counts twice across a relaunch's
   * repeated empties. Counted in the cell's `poolCaps`.
   */
  poolCap?: boolean;
  /**
   * The attempt's empty finish carried a recorded healthy no-op WHY tag —
   * `already_done` or `no_change_needed`. Counted in the cell's
   * `emptyNoops` evidence beside the failure counts; never a pattern,
   * same join and consume-once rule as `poolCap`.
   */
  emptyNoop?: boolean;
  /**
   * The attempt's reconciler verdict resolved `closed` unmerged while
   * its own unambiguously claimed pull request's newest recorded
   * cross-review verdict was `reject` stamped at or before the close —
   * the fleet's review-bounce failure the generic `closed` state
   * cannot name. Only set through the caller-supplied `reviewRejects`
   * join; jobs-ledger only.
   */
  reviewReject?: boolean;
  /**
   * The reject verdict's recorded reason codes that marked this
   * attempt — set only alongside `reviewReject` through the
   * caller-supplied `reviewRejectReasons` join, already filtered to
   * bounded labels; tallied in the cell's `reviewRejectReasons`.
   */
  reviewRejectReasons?: readonly string[];
  /**
   * The attempt resolved `closed` while a recorded provider-wall
   * receipt for its job fell inside the attempt's launch era — the
   * fleet's confirmed proof the run died on a usage-limit, quota or
   * auth wall. Set by the post-pass era join; jobs-ledger only;
   * counted in the cell's `wallDeaths`.
   */
  wallDeath?: boolean;
  /**
   * The newest in-era provider-wall receipt's cause label — the
   * advisory's `rate-limit` trigger or a hold's bounded pattern id.
   * Set only alongside `wallDeath`; tallied in the cell's
   * `wallCauses`.
   */
  wallCause?: string;
  /**
   * The attempt's empty finish carried the dispatcher's recorded
   * `failure_reason` label — the bounded `classify_empty_failure`
   * cause naming why the run produced nothing. Set only on the
   * jobs-ledger dialect's `empty: true` close; counted in the cell's
   * `failureReasons` tally.
   */
  emptyCause?: string;
  /**
   * The attempt's verdict row's unambiguously claimed pull request
   * carried a resolved merge-queue CI first-pass verdict — true when
   * the recorded checks passed first try, false when a check failure
   * was observed. Set only through the caller-supplied `ciFirstPass`
   * join; jobs-ledger only; counted in the cell's
   * `ciFirstPassKnown`/`ciFirstPasses`.
   */
  ciFirstPass?: boolean;
}

type ParsedEvent = AssignEvent | OutcomeEvent;

const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** RQ-BATCH-* session ids are dispatch infrastructure, never task attempts. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** batcher.RETRY — per-line batch outcomes that requeue the member without a publish, so the attempt is dead. */
const BATCH_RETRY_OUTCOMES: ReadonlySet<string> = new Set(['failed', 'deferred', 'unreported']);
/** PR URL spellings the jobs ledger and its reconciler rows carry (router/outcomes.ts reads the same set). */
const PR_URL_KEYS = ['url', 'pr_url', 'prUrl', 'pr'] as const;
/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit (same grammar router/outcomes.ts applies). */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;
const STAMP = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (\S+)(?: (.*))?$/;
const RESOURCE_WORDS: Readonly<Record<string, string>> = {
  'codex-cmp': 'Codex CMP (retired)',
  'codex-personal': 'personal Codex',
  devin: 'Devin',
  claude: 'Claude',
  'local-omlx': 'local oMLX',
  'grok-build': 'Grok',
  'grok-ultra': 'Grok Ultra',
  'claude-api': 'Claude API',
};
const MODEL_WORDS: Readonly<Record<string, string>> = {
  'swe-2-max': 'SWE-2 Max',
  'swe-2-max-lightning': 'SWE-2 Max Lightning',
  'kimi-k3': 'Kimi K3',
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  opus: 'Opus',
  'gpt-5.4': 'GPT-5.4',
};
const PATTERN_ORDER: Readonly<Record<ImprovementPattern, number>> = {
  breakage: 0,
  revert: 1,
  dirty: 2,
  fixup: 3,
  'empty-failure': 4,
  'launch-death': 5,
  'publish-death': 6,
  'pool-cap': 7,
  'provider-wall': 8,
  'empty-cause': 9,
  'review-reject': 10,
  'ci-failure': 11,
  'low-merge': 12,
  'slow-merge': 13,
};

function ident(value: unknown): value is string {
  return typeof value === 'string' && IDENT.test(value) && !value.includes('..');
}

export function resourceWords(resource: string): string {
  return RESOURCE_WORDS[resource] ?? resource.replace(/[-_]+/g, ' ');
}

export function modelWords(model: string): string {
  return MODEL_WORDS[model] ?? model.replace(/[-_]+/g, ' ');
}

function eventMs(date: string, clock: string): number {
  if (!CLOCK.test(clock)) return NaN;
  const iso = `${date}T${clock}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== `${date}T${clock}`) return NaN;
  return ms;
}

function finiteNumber(value: unknown, max = 1e12): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}

function normalizeState(value: unknown): OutcomeEvent['state'] | null {
  if (typeof value !== 'string') return null;
  switch (value.toLowerCase().replace(/_/g, '-')) {
    case 'merged':
    case 'merge':
      return 'merged';
    case 'closed':
    case 'close':
      return 'closed';
    case 'dirty':
      return 'dirty';
    case 'fixup':
    case 'fix-up':
      return 'fixup';
    default:
      return null;
  }
}

function splitFields(rest: string): { positional: string[]; kv: Record<string, string> } | null {
  const positional: string[] = [];
  const kv: Record<string, string> = {};
  for (const token of rest.split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf('=');
    if (eq === -1) {
      if (Object.keys(kv).length > 0) return null;
      positional.push(token);
      continue;
    }
    const key = token.slice(0, eq);
    const raw = token.slice(eq + 1);
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || raw === '' || raw.length > 80 || Object.hasOwn(kv, key)) return null;
    kv[key] = raw;
  }
  return { positional, kv };
}

function pickIdent(kv: Record<string, string>, positional: string[], index: number, ...keys: string[]): string | null {
  for (const key of keys) {
    if (Object.hasOwn(kv, key)) return ident(kv[key]) ? kv[key]! : null;
  }
  const value = positional[index];
  return ident(value) ? value! : null;
}

function assignFrom(fields: { positional: string[]; kv: Record<string, string> }, atMs: number): AssignEvent | null {
  const job = pickIdent(fields.kv, fields.positional, 0, 'job');
  const repo = pickIdent(fields.kv, fields.positional, 1, 'repo');
  const resource = pickIdent(fields.kv, fields.positional, 2, 'resource');
  const model = pickIdent(fields.kv, fields.positional, 3, 'model');
  const jobType = pickIdent(fields.kv, fields.positional, 4, 'jobType', 'type');
  if (!job || !repo || !resource || !model || !jobType) return null;
  return { kind: 'assign', job, repo, resource, model, jobType, atMs };
}

function outcomeFrom(fields: { positional: string[]; kv: Record<string, string> }): OutcomeEvent | null {
  const job = pickIdent(fields.kv, fields.positional, 0, 'job');
  const state = normalizeState(fields.kv['state'] ?? fields.kv['outcome'] ?? fields.positional[1]);
  const usage = finiteNumber(fields.kv['usage']);
  const minutes = fields.kv['minutes'] === undefined ? null : finiteNumber(fields.kv['minutes'], 1e7);
  const breakage = fields.kv['breakage'] === undefined ? 0 : finiteNumber(fields.kv['breakage'], 1);
  if (!job || !state || usage === null || breakage === null || (breakage !== 0 && breakage !== 1)) return null;
  if (fields.kv['minutes'] !== undefined && minutes === null) return null;
  return { kind: 'outcome', job, state, usage, minutes, breakage };
}

function jsonRecord(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringField(row: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function jsonEvent(row: Record<string, unknown>): ParsedEvent | null {
  const event = (stringField(row, 'event', 'kind', 'type') ?? '').toLowerCase();
  const kv: Record<string, string> = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'string' || typeof value === 'number') kv[key] = String(value);
  }
  if (event === 'assign' || event === 'assigned' || event === 'launch' || event === 'launched') {
    return assignFrom({ positional: [], kv }, Date.parse(String(row['ts'])));
  }
  if (event === 'outcome' || event === 'result' || event === 'resolved') {
    return outcomeFrom({ positional: [], kv });
  }
  return null;
}

function parseEvents(text: string): { events: ParsedEvent[]; malformed: number } {
  const events: ParsedEvent[] = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('{')) {
      const row = jsonRecord(trimmed);
      const event = row ? jsonEvent(row) : null;
      if (!row || !event || !Number.isFinite(Date.parse(String(row['ts'] ?? '')))) malformed += 1;
      else events.push(event);
      continue;
    }
    const match = STAMP.exec(trimmed);
    if (!match || !Number.isFinite(eventMs(match[1]!, match[2]!))) {
      malformed += 1;
      continue;
    }
    const kind = match[3]!.toUpperCase();
    if (kind !== 'ASSIGN' && kind !== 'LAUNCH' && kind !== 'OUTCOME') continue;
    const fields = splitFields(match[4] ?? '');
    if (!fields) {
      malformed += 1;
      continue;
    }
    // Older launch lines are `LAUNCH job repo lane tier`. They are not this
    // loop's assignments, and a real dispatch log is full of them.
    if (kind !== 'OUTCOME' && fields.positional.length < 5
      && !Object.hasOwn(fields.kv, 'resource') && !Object.hasOwn(fields.kv, 'model')) continue;
    const event = kind === 'OUTCOME' ? outcomeFrom(fields) : assignFrom(fields, eventMs(match[1]!, match[2]!));
    if (!event) malformed += 1;
    else events.push(event);
  }
  return { events, malformed };
}

function blankCell(resource: string, model: string, jobType: string, repo: string): Cell {
  return {
    resource, model, jobType, repo,
    attempts: 0, censored: 0, reverted: 0, merges: 0, goodMerges: 0, breakages: 0, dirty: 0, fixups: 0,
    emptyFailures: 0, launchDeaths: 0, publishDeaths: 0, poolCaps: 0, emptyNoops: 0, reviewRejects: 0,
    reviewRejectReasons: null, reviewRejectReasonCounts: new Map(),
    wallDeaths: 0, wallCauses: null, wallCauseCounts: new Map(),
    failureReasons: null, failureReasonCounts: new Map(),
    usage: 0, usageAllowance: 0, usageAllowanceKnown: 0, mergeMinutes: 0, timedMerges: 0, usageAttempts: 0,
    mergeRate: 0, goodMergeRate: 0, breakageRate: 0, dirtyRate: 0, fixupRate: 0,
    emptyFailureRate: 0, launchDeathRate: 0, publishDeathRate: 0, poolCapRate: 0, reviewRejectRate: 0,
    wallDeathRate: 0, ciFirstPassKnown: 0, ciFirstPasses: 0, ciFirstPassRate: null,
    meanUsage: 0, meanMinutesToMerge: null,
  };
}

function cellKey(resource: string, model: string, jobType: string, repo: string): string {
  return `${resource}\0${model}\0${jobType}\0${repo}`;
}

/** The published wall-cause tally keeps the top eight labels, largest first. */
const WALL_CAUSE_TALLY_LIMIT = 8;

function wallCausesView(counts: ReadonlyMap<string, number>): { cause: string; count: number }[] | null {
  if (counts.size === 0) return null;
  return [...counts.entries()]
    .map(([cause, count]) => ({ cause, count }))
    .sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause))
    .slice(0, WALL_CAUSE_TALLY_LIMIT);
}

/** The published per-label reason tally keeps the top eight labels, largest first. */
const REASON_TALLY_LIMIT = 8;

function reasonTallyView(counts: ReadonlyMap<string, number>): { reason: string; count: number }[] | null {
  if (counts.size === 0) return null;
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, REASON_TALLY_LIMIT);
}

function publish(cell: Cell): OutcomeCellView {
  const attempts = cell.attempts;
  const { mergeMinutes, timedMerges, usageAttempts: _usageAttempts, wallCauseCounts, wallCauses: _wallCauses, failureReasonCounts, failureReasons: _failureReasons, reviewRejectReasonCounts, reviewRejectReasons: _reviewRejectReasons, ...view } = cell;
  return {
    ...view,
    wallCauses: wallCausesView(wallCauseCounts),
    failureReasons: reasonTallyView(failureReasonCounts),
    reviewRejectReasons: reasonTallyView(reviewRejectReasonCounts),
    mergeRate: attempts > 0 ? cell.merges / attempts : 0,
    goodMergeRate: attempts > 0 ? cell.goodMerges / attempts : 0,
    breakageRate: attempts > 0 ? cell.breakages / attempts : 0,
    dirtyRate: attempts > 0 ? cell.dirty / attempts : 0,
    fixupRate: attempts > 0 ? cell.fixups / attempts : 0,
    emptyFailureRate: attempts > 0 ? cell.emptyFailures / attempts : 0,
    launchDeathRate: attempts > 0 ? cell.launchDeaths / attempts : 0,
    publishDeathRate: attempts > 0 ? cell.publishDeaths / attempts : 0,
    poolCapRate: attempts > 0 ? cell.poolCaps / attempts : 0,
    reviewRejectRate: attempts > 0 ? cell.reviewRejects / attempts : 0,
    wallDeathRate: attempts > 0 ? cell.wallDeaths / attempts : 0,
    ciFirstPassRate: cell.ciFirstPassKnown > 0 ? cell.ciFirstPasses / cell.ciFirstPassKnown : null,
    meanUsage: attempts > 0 ? cell.usage / attempts : 0,
    meanMinutesToMerge: timedMerges > 0 ? mergeMinutes / timedMerges : null,
  };
}

/** A day. The merge queue is not instant, so a younger unresolved PR is still pending. */
const CENSOR_FLOOR_MINUTES = 24 * 60;
/** Twice the slowest ordinary merge: past that, waiting longer is not going to merge it. */
const CENSOR_SLACK = 2;

/**
 * The horizon H, from the log: twice the 95th percentile (nearest rank) of the
 * minutes-to-merge of merged jobs, never under one day. With no timed merges it
 * is the floor.
 */
function derivedCensorHorizon(events: readonly ParsedEvent[]): number {
  const minutes = events
    .filter((e): e is OutcomeEvent => e.kind === 'outcome' && e.state === 'merged' && e.minutes !== null)
    .map((e) => e.minutes!)
    .sort((a, b) => a - b);
  if (minutes.length === 0) return CENSOR_FLOOR_MINUTES;
  const p95 = minutes[Math.max(0, Math.ceil(0.95 * minutes.length) - 1)]!;
  return Math.max(CENSOR_FLOOR_MINUTES, CENSOR_SLACK * p95);
}

/** Turn the router config into censor options. Off unless `censorUnmerged` is exactly true. */
export function censorFromConfig(router: CensorConfig | undefined, nowMs: number): CensorOptions | undefined {
  if (router?.censorUnmerged !== true) return undefined;
  const hours = router.censorHorizonHours;
  const horizonMinutes = typeof hours === 'number' && Number.isFinite(hours) && hours > 0 ? hours * 60 : undefined;
  return { nowMs, ...(horizonMinutes === undefined ? {} : { horizonMinutes }) };
}

function fold(events: readonly ParsedEvent[], malformed: number, censor?: CensorOptions): OutcomeLearning {
  const cells = new Map<string, Cell>();
  const open = new Map<string, AssignEvent>();
  let finished = 0;
  for (const event of events) {
    if (event.kind === 'assign') {
      open.set(event.job, event);
      continue;
    }
    const assign = open.get(event.job);
    if (!assign) {
      malformed += 1;
      continue;
    }
    open.delete(event.job);
    const key = cellKey(assign.resource, assign.model, assign.jobType, assign.repo);
    const cell = cells.get(key) ?? blankCell(assign.resource, assign.model, assign.jobType, assign.repo);
    cell.attempts += 1;
    if (event.usage !== null) {
      cell.usage += event.usage;
      cell.usageAttempts += 1;
      if (event.usageUnit !== 'tokens') {
        cell.usageAllowance += event.usage;
        cell.usageAllowanceKnown += 1;
      }
    }
    switch (event.state) {
      case 'merged':
        cell.merges += 1;
        if (event.breakage === 0) cell.goodMerges += 1;
        if (event.minutes !== null) {
          cell.mergeMinutes += event.minutes;
          cell.timedMerges += 1;
        }
        break;
      case 'closed':
        break;
      case 'reverted':
        cell.reverted += 1;
        break;
      case 'dirty':
        cell.dirty += 1;
        break;
      case 'fixup':
        cell.fixups += 1;
        break;
      default: {
        const neverState: never = event.state;
        void neverState;
        break;
      }
    }
    if (event.breakage === 1) cell.breakages += 1;
    // Merge-queue friction is additive evidence, not a state: a merged
    // attempt whose PR recorded conflicts counts its merge AND its dirty
    // friction, exactly like a breakage=1 merge counts both.
    if (event.mergeDirty === true) cell.dirty += 1;
    if (event.mergeFixup === true) cell.fixups += 1;
    // Dead-attempt evidence is additive like the friction flags: the
    // attempt keeps its closed state while the cell's named-cause counts
    // record why it produced nothing.
    if (event.emptyFailure === true) cell.emptyFailures += 1;
    if (event.launchDeath === true) cell.launchDeaths += 1;
    if (event.publishDeath === true) cell.publishDeaths += 1;
    if (event.poolCap === true) cell.poolCaps += 1;
    if (event.emptyNoop === true) cell.emptyNoops += 1;
    // A review-rejected close is additive named-cause evidence like the
    // dead-attempt flags: the attempt keeps its `closed` state while the
    // cell's count records that independent review is why it produced
    // nothing. The verdict's own recorded reason codes tally beside the
    // count the same way wall causes and empty-finish causes do, so the
    // improvement job can name which objection keeps recurring.
    if (event.reviewReject === true) {
      cell.reviewRejects += 1;
      if (event.reviewRejectReasons !== undefined) {
        for (const reason of event.reviewRejectReasons) {
          cell.reviewRejectReasonCounts.set(reason, (cell.reviewRejectReasonCounts.get(reason) ?? 0) + 1);
        }
      }
    }
    // A recorded provider wall is additive named-cause evidence like the
    // other dead-attempt flags: the attempt keeps its `closed` state
    // while the cell's count and per-cause tally record that a
    // confirmed provider wall — not an unexplained close — is why it
    // produced nothing.
    if (event.wallDeath === true) {
      cell.wallDeaths += 1;
      if (event.wallCause !== undefined) {
        cell.wallCauseCounts.set(event.wallCause, (cell.wallCauseCounts.get(event.wallCause) ?? 0) + 1);
      }
    }
    // The finish row's own recorded cause is additive evidence too:
    // each empty close contributes its failure_reason label to the
    // cell's per-cause tally, so recurring provider walls, sandbox
    // denials and exit-status capture gaps read beside the class
    // counts — including the `unknown`-class finishes emptyFailures
    // deliberately skips.
    if (event.emptyCause !== undefined) {
      cell.failureReasonCounts.set(event.emptyCause, (cell.failureReasonCounts.get(event.emptyCause) ?? 0) + 1);
    }
    // A resolved merge-queue CI verdict is additive evidence like the
    // named-cause flags: the attempt keeps its state while the cell's
    // known/passed tallies record whether its pull request's checks
    // went green on the first try — verdicts the merge-queue friction
    // flags cannot see (unrelated check failures, clean passes).
    if (event.ciFirstPass !== undefined) {
      cell.ciFirstPassKnown += 1;
      if (event.ciFirstPass) cell.ciFirstPasses += 1;
    }
    if (!Number.isSafeInteger(cell.attempts) || !Number.isFinite(cell.usage)) {
      malformed += 1;
      continue;
    }
    cells.set(key, cell);
    finished += 1;
  }
  reconcileUsage(cells);
  if (censor !== undefined && Number.isFinite(censor.nowMs)) {
    finished += censorStale(cells, open, events, censor);
  }
  return {
    finished,
    malformed,
    cells: [...cells.values()].map(publish).sort((a, b) =>
      b.attempts - a.attempts || a.resource.localeCompare(b.resource) || a.model.localeCompare(b.model)
      || a.jobType.localeCompare(b.jobType) || a.repo.localeCompare(b.repo)),
  };
}

/**
 * Count each assignment still unresolved past the horizon as one failed attempt
 * in its cell. Younger ones stay pending and are not counted. The allowance a
 * censored attempt spent is unknown, so it is charged the mean of its cell's
 * finished attempts (the fleet mean for a cell with none): that keeps a lane
 * from looking cheap because its PRs never reported a cost. Merged scoring is
 * untouched. Returns how many attempts were added.
 */
function censorStale(
  cells: Map<string, Cell>,
  open: ReadonlyMap<string, AssignEvent>,
  events: readonly ParsedEvent[],
  censor: CensorOptions,
): number {
  const horizon = censor.horizonMinutes !== undefined && Number.isFinite(censor.horizonMinutes) && censor.horizonMinutes > 0
    ? censor.horizonMinutes
    : derivedCensorHorizon(events);
  const stale = new Map<string, { assign: AssignEvent; count: number }>();
  for (const assign of open.values()) {
    if (!((censor.nowMs - assign.atMs) / 60_000 > horizon)) continue;
    const key = cellKey(assign.resource, assign.model, assign.jobType, assign.repo);
    const entry = stale.get(key) ?? { assign, count: 0 };
    entry.count += 1;
    stale.set(key, entry);
  }
  let fleetUsage = 0;
  let fleetAttempts = 0;
  for (const cell of cells.values()) {
    fleetUsage += cell.usage;
    fleetAttempts += cell.attempts;
  }
  const fleetMean = fleetAttempts > 0 ? fleetUsage / fleetAttempts : 0;
  let added = 0;
  for (const [key, { assign, count }] of stale) {
    const cell = cells.get(key) ?? blankCell(assign.resource, assign.model, assign.jobType, assign.repo);
    const mean = cell.attempts > 0 ? cell.usage / cell.attempts : fleetMean;
    cell.attempts += count;
    cell.censored += count;
    cell.usage += mean * count;
    cell.usageAttempts += count;
    cells.set(key, cell);
    added += count;
  }
  return added;
}

/**
 * Charge each finished attempt whose outcome carried no usage reading the mean
 * of the attempts that did report one — the cell's own mean, else the fleet's.
 * When no attempt anywhere reported usage there is no measured cost to
 * project, so nothing is added: missing readings never read as zero spend.
 */
function reconcileUsage(cells: Map<string, Cell>): void {
  let fleetUsage = 0;
  let fleetMeasured = 0;
  for (const cell of cells.values()) {
    fleetUsage += cell.usage;
    fleetMeasured += cell.usageAttempts;
  }
  const fleetMean = fleetMeasured > 0 ? fleetUsage / fleetMeasured : 0;
  for (const cell of cells.values()) {
    const missing = cell.attempts - cell.usageAttempts;
    if (missing <= 0) continue;
    const mean = cell.usageAttempts > 0 ? cell.usage / cell.usageAttempts : fleetMean;
    cell.usage += mean * missing;
    cell.usageAttempts = cell.attempts;
  }
}

/**
 * Learn from a dispatch event log. Malformed lines are counted and skipped.
 * Without `censor`, an assignment with no outcome is invisible, as before.
 */
export function learnOutcomes(text: string, censor?: CensorOptions): OutcomeLearning {
  const parsed = parseEvents(text);
  return fold(parsed.events, parsed.malformed, censor);
}

/** First non-empty PR URL spelling on a ledger row; null when none is recorded. */
function rowPrUrl(row: Record<string, unknown>): string | null {
  for (const key of PR_URL_KEYS) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** `owner/repo#n` (lowercase repo) for a pull URL; null when the URL is not that shape. */
function pullRequestKey(url: string): string | null {
  const match = GITHUB_PULL_URL.exec(url);
  return match ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}` : null;
}

/**
 * PR URL → claiming job, kept only when exactly one job claims the URL —
 * the same unambiguous-claim rule the router outcome fold applies, so a
 * contested or foreign URL never resolves to a job. Batch session ids are
 * infrastructure and never claim. Built only when the caller supplied
 * standing revert keys; the scan itself is a best-effort evidence pass
 * (malformed lines are the main pass's count, not this one's).
 */
function prUrlClaims(lines: readonly string[]): Map<string, string> {
  const claims = new Map<string, Set<string>>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      row = value as Record<string, unknown>;
    } catch { continue; }
    if (isNodePoolLedgerRow(row)) continue;
    const job = ledgerJobId(row);
    const url = rowPrUrl(row);
    if (job === null || job.startsWith(BATCH_SESSION_PREFIX) || url === null) continue;
    const set = claims.get(url) ?? new Set<string>();
    set.add(job);
    claims.set(url, set);
  }
  const urlToJob = new Map<string, string>();
  for (const [url, jobs] of claims) {
    if (jobs.size === 1) urlToJob.set(url, [...jobs][0]!);
  }
  return urlToJob;
}

/**
 * The jobs-ledger dialect: dispatchd's `launch` rows are the assigns — `lane`
 * is the resource and `tier` keys job type, the only work-shape field the
 * ledger records — `finish` rows carry the token reading (`tokens_total`) an
 * outcome joins by job id, and the metrics-outcomes reconciler's terminal
 * rows are the merge verdicts. A `finish` row recording `empty: true` is the
 * attempt's own death certificate — the diff check found nothing publishable,
 * so no PR can ever carry a verdict — and resolves its open assign as a
 * closed non-merge charged with the row's own `tokens_total`; `empty`
 * absent, `false` or `null` (unmeasured) leaves the attempt open, and
 * `pool_error`/`failure_class`/`failure_reason`/`empty_class` can ride a
 * finish whose diff still publishes so they never close on their own.
 * The same `empty: true` close also carries the row's own recorded
 * `failure_reason` — dispatchd's `classify_empty_failure` label naming
 * why the run produced nothing (a provider wall, sandbox denial,
 * missing tool, launch timeout, exit-status capture gap or the
 * residual nonzero-exit bucket) — into the outcome's `emptyCause`
 * flag, tallied per cell as `failureReasons` and read by the
 * `empty-cause` improvement pattern. The label joins only in the
 * bounded identifier shape and each empty close contributes its own
 * row's cause, so a relaunch's repeated empties count honestly.
 * `launch_failed`/`launch_terminal` rows are the
 * recorded death of an attempt: each resolves its open assign as a closed
 * non-merge so a requeued relaunch counts as a second attempt instead of
 * silently overwriting the first in the fold's open map. Only rows naming a
 * job whose `launch` assign is still open in this window resolve — spawn
 * failures that never wrote a `launch` row, sibling terminal rows for the
 * same dead attempt, and tails truncated before the assign all skip without
 * counting as malformed. Operational rows (concurrency, posture, route
 * decisions, claims that never launched) are not outcome evidence and are
 * skipped without counting as malformed.
 *
 * `job_terminated` rows are the synthesized termination evidence
 * fleet/jobs-ledger-dialect.ts emits for kills jobs.jsonl never gets a
 * terminal row for — the watchdog's REAP verdict, the stray-stop reaper's
 * stuck-bar SIGKILL and its ghost closes. They are evidence, not lifecycle:
 * a kill stamped between a job's previous launch and its relaunch closes
 * the superseded attempt as it is replaced, and a post-pass closes a
 * still-open attempt when a kill stamp lands after that attempt's own
 * launch — a kill from an earlier era proves nothing about the relaunch
 * that replaced it. The close is the plain `closed` non-merge every other
 * recorded death resolves to; the row itself never resolves a verdict, so
 * a recorded jobs.jsonl outcome for the same job stays authoritative.
 *
 * Node-pool producer rows (`fleet.session-pool.v1`,
 * `phm-node-runner.v1` — jobs-ledger-dialect.isNodePoolLedgerRow) are a
 * different dialect entirely: `job` is the per-attempt id and `jobId` the
 * logical `ready:*` queue id, and no row carries the assign fields a cell
 * needs, so a session-pool `launch` — which reuses the dispatchd event
 * name — would otherwise count malformed and every `finish` would key
 * usage on a phantom claim id. They are node-execution evidence the
 * router outcome fold already consumes; here they skip like any other
 * operational row.
 *
 * Batch sessions (RQ-BATCH-*) launch under the session id, which is
 * infrastructure and never an attempt — member jobs get `batch_claim` rows
 * instead of `launch` rows. A claim is held until the session's own `launch`
 * row, which opens one attempt per recorded member at the session's stamp,
 * so a bundle released before launch (spawn failure, route-lock busy) counts
 * nothing exactly like a solo launch that never wrote its `launch` row. A
 * member's `task_outcome` row closes its attempt as unmerged only for the
 * requeue words (`failed`/`deferred`/`unreported`); `done`/`skipped` members
 * still publish on their own and resolve on the reconciler verdict. A
 * `launch_failed`/`launch_terminal` row naming the session id closes every
 * member attempt it opened. Members get no per-member `finish` row, so
 * their usage stays unmeasured and reconcileUsage charges the cell mean.
 *
 * Revert evidence is job-scoped and read across the whole retained window
 * before any verdict resolves — the same vocabulary slot-yield,
 * reward-feed and the router outcome fold share (`hasRevertEvidence`:
 * reverted:true, a parseable reverted_at/revertedAt stamp, or a
 * revert/reverted event or state name; explicit reverted:false is not
 * evidence). A MERGED verdict recorded at or before the job's newest
 * revert-evidence line resolves as `reverted`, never a held merge: the
 * merge did not hold, the attempt still spent its recorded usage, and the
 * cell's `reverted` count keeps the discount visible. Revert evidence
 * older than the verdict belongs to an earlier merge era and does not
 * discount it — a later merge is a fresh held merge, matching
 * reward-feed's merge-after-revert rule. An attempt still open at the end
 * of the window whose job carries revert evidence recorded after its own
 * launch resolves `reverted` too: the revert proves a merge existed and
 * did not hold, so the attempt is a recorded failure rather than missing
 * data for the censor horizon.
 *
 * The publish station's own verdict is the attempt's answer to "did the
 * finished work become a pull request". reap-one.sh writes a bounded
 * `class` on its `publish` row (`pr`, `archived`, `empty`, `denied`,
 * `unknown`, `abort_<word>`) and PUBLISHED-phase rows carry the same
 * field when they record one; the fold keeps the newest bounded class per
 * job and, after every other resolution, closes a still-open attempt whose
 * newest class is a recorded non-PR disposition — `empty`, `archived`,
 * `denied` or an `abort_*` gate abort — as `closed` with `publishDeath`,
 * a recorded failure carrying the attempt's recorded spend instead of
 * waiting out the censor horizon. A recorded `pr` class vetoes the close:
 * the station already reported a pull request, so only the reconciler's
 * verdict may resolve the attempt. `unknown` and foreign labels record no
 * disposition, and a relaunch is a fresh assign exactly like every other
 * requeue.
 *
 * A second revert source joins when the caller supplies the standing keys
 * resolved from `improve/revert-outcomes.jsonl` (`phm fleet reverts
 * --record` detections — reverts only git history proves, which the jobs
 * ledger and dispatch log never record): a MERGED verdict whose own PR URL
 * is claimed by exactly that job (`prUrlClaims`, the same unambiguous-claim
 * rule the router outcome fold applies) and whose `owner/repo#n` key stands
 * in the set resolves `reverted` instead of a held merge. The check reads
 * the verdict row's own URL, so a relaunch's merge of a different PR is a
 * fresh held merge exactly like the in-ledger era rule, and a contested or
 * foreign claim never discounts. Keys that are absent, empty or unmatched
 * change nothing — git-only reverts the ledger never wrote still count as
 * the merges they were.
 *
 * Merge-queue friction joins through the same claim rule when the caller
 * supplies the per-PR evidence `foldMergeEvents` produces from
 * metrics/merge-events.jsonl (`mergeQueue`, keyed `owner/repo#n`): a verdict
 * whose own PR URL is claimed by exactly that job reads the PR's recorded
 * rows — conflicts, recuts or a conflict `blocked` reason mark the attempt
 * `mergeDirty`, and required-check failures or retry failures mark it
 * `mergeFixup`. The flags are additive like `breakage`: the attempt keeps
 * its merged/closed/reverted state while the cell's dirty/fixups counts —
 * which the dirty and fixup improvement patterns read — finally see fleet
 * evidence instead of only the dispatch log's exclusive dirty/fixup states.
 * Non-required check observations, plain retries, pending checks and every
 * PR no verdict claims unambiguously contribute nothing; absent, empty or
 * unmatched evidence changes nothing.
 *
 * A fourth evidence source joins the same way when the caller supplies the
 * standing `owner/repo#n` keys of PRs a red-master incident recorded as the
 * culprit (`breakagePrKeys`, resolved from `metrics/red-master.jsonl` by
 * `redMasterBreakageKeys` in improve/merge-bisect-backlog.ts): a MERGED
 * verdict whose own PR URL is claimed by exactly that job and whose key
 * stands in the set resolves with `breakage: 1` — the merge is recorded as
 * having broken the default branch whether it was later reverted or fixed
 * forward, the failure mode the reverted join cannot see. The flag is
 * additive like the friction flags: the attempt keeps its merged/reverted
 * state, still counts its merge, and lands in the cell's `breakages` total
 * while a held merge with breakage no longer counts a `goodMerge` — so
 * `breakageRate`, the `breakage` improvement pattern and every good-merge
 * posterior finally see fix-forward breakage instead of reading it as a
 * clean ship. Only MERGED verdicts can carry it — a CLOSED row never
 * counts a breakage — and absent, empty or unmatched keys change nothing.
 *
 * A fifth evidence source joins the same way when the caller supplies the
 * per-job WHY tags folded from `metrics/empty-tags.jsonl` (`emptyTags`,
 * the `foldEmptyTags` map `job.empty-tag.v1` receipts produce): an
 * `empty: true` finish close whose job carries a recorded tag resolves
 * with `poolCap` when the tag is `pool_cap` — the fleet's recorded "model
 * limit or quota" cause, counted in the cell's `poolCaps` and read by the
 * `pool-cap` improvement pattern — or `emptyNoop` when the tag is
 * `already_done`/`no_change_needed`, counted in the cell's `emptyNoops`
 * evidence. The tag ledger keeps one verdict per job, so the first
 * recorded empty close consumes it and a relaunch's repeated empties
 * never double-count; `blocked`, `unknown` and foreign tags set neither
 * flag, and absent, empty or unmatched evidence changes nothing.
 *
 * The jobs ledger's own provider-wall receipts join without any
 * caller argument — they are rows of the same text the pass already
 * parses: the session-handoff advisory's `rate-limit` verdict
 * (schema `session-failover.v1`) and the autobackoff scanners'
 * `autobackoff_hold` receipts (a bounded pattern id — the producers
 * and the excluded `quota-exhausted`/`pool` rows are the ones
 * learn/propose.ts's providerWallReceipt documents). The scanners
 * write after the run ends, so a receipt cannot be ordered against
 * the terminal stamp: the post-pass attributes each receipt to the
 * attempt whose launch window — its launch line through the line
 * before the job's next launch — contains it, and a closed attempt
 * with any in-era receipt resolves with `wallDeath` plus `wallCause`,
 * the newest in-era receipt's label, counted in the cell's
 * `wallDeaths`/`wallCauses` and read by the `provider-wall`
 * improvement pattern. Merged and reverted attempts keep their
 * verdict — a wall during shipped work is episode evidence —
 * receipts outside every recorded attempt era stay unattributed, and
 * absent receipts change nothing.
 */
function ledgerAssign(row: Record<string, unknown>): AssignEvent | null {
  const job = ledgerJobId(row);
  const repo = row['repo'];
  const resource = ledgerLane(row);
  const model = row['model'];
  const jobType = row['tier'];
  const atMs = ledgerAtMs(row);
  if (!ident(job) || !ident(repo) || !ident(resource) || !ident(model) || !ident(jobType)
    || atMs === null || !Number.isFinite(atMs)) return null;
  return { kind: 'assign', job, repo, resource, model, jobType, atMs };
}

/**
 * The finish row's empty-failure class, mirroring dispatchd's
 * `classify_empty` (contrib/mac/launch_precheck.py): the recorded
 * `empty_class` wins when it carries the closed vocabulary; rows written
 * before the field existed re-derive it from the same `exit_code`/
 * `pool_error` evidence — a pool error or nonzero exit is `error`, a
 * clean zero exit is the healthy `no_diff` no-op, and anything else is
 * `unknown`. Null when the row's `empty` flag is not the explicit true —
 * absent, false and null are unmeasured or non-empty, never a class.
 */
function ledgerEmptyFailureKind(row: Record<string, unknown>): 'error' | 'no_diff' | 'unknown' | null {
  if (row['empty'] !== true) return null;
  const recorded = row['empty_class'];
  if (recorded === 'error' || recorded === 'no_diff' || recorded === 'unknown') return recorded;
  const poolError = row['pool_error'];
  const exitCode = row['exit_code'];
  const exitIsInt = typeof exitCode === 'number' && Number.isInteger(exitCode);
  if (poolError || (exitIsInt && exitCode !== 0)) return 'error';
  if (exitIsInt && exitCode === 0) return 'no_diff';
  return 'unknown';
}

/**
 * The finish row's recorded `failure_reason` label — dispatchd's
 * `classify_empty_failure` verdict (contrib/mac/launch_precheck.py)
 * naming why an empty finish produced nothing. The producer's
 * vocabulary is a closed set of snake_case identifiers, but the fold
 * accepts any bounded identifier label so a producer-side addition
 * degrades to recorded evidence rather than disappearing; malformed
 * values — non-strings, prose, oversized or out-of-shape labels — are
 * skipped, never recorded raw. Null when the row recorded none:
 * rows predating the field, non-empty finishes (the classifier
 * returns null for them by construction) and every other event kind
 * carry no cause.
 */
const EMPTY_CAUSE_LABEL = /^[a-z][a-z0-9_-]{0,63}$/;

function ledgerEmptyCause(row: Record<string, unknown>): string | null {
  const reason = row['failure_reason'];
  return typeof reason === 'string' && EMPTY_CAUSE_LABEL.test(reason) ? reason : null;
}

/** The bounded publish-class label reap-one.sh/publish.sh write — the same shape router/outcomes.ts accepts. */
const PUBLISH_CLASS = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Whether a recorded publish class is the publish station's terminal
 * non-PR verdict: `empty` (nothing publishable reached the station),
 * `archived` (the work was shelved), `denied` (a gate refused it) or an
 * `abort_*` gate abort. `pr` leaves a pull request whose merge verdict is
 * still pending, `unknown` records no disposition, and any other bounded
 * label is foreign evidence — all keep the attempt open for the reconciler
 * or the censor horizon.
 */
function ledgerPublishDeathClass(value: string): boolean {
  return value === 'empty' || value === 'archived' || value === 'denied' || value.startsWith('abort_');
}

/**
 * The jobs ledger's own provider-wall receipts — the fleet's recorded
 * proof a run died on a provider wall, mirrored from the producers
 * learn/propose.ts's providerWallReceipt documents (the router outcome
 * fold reads the same rows): the session-handoff advisory's `rate-limit`
 * verdict (contrib/mac/session_handoff.py — a run attempt's log tail
 * matched a usage-limit pattern AND the attempt failed or produced no
 * usable work) and the autobackoff scanners' `autobackoff_hold`
 * receipts (contrib/mac/dispatchd.py — a confirmed usage/quota or auth
 * wall hold, written only after the run's outcome was proven failed or
 * workless). Both are per-job post-hoc cause evidence, never terminal
 * rows. The advisory's `quota-exhausted` verdict is a pending-job
 * market decision about dispatch, not a run failure, and the
 * slot-throttle `pool` rows are scan-time log-tail detections that
 * fire on recovered and in-flight runs alike — neither joins.
 */
const HANDOFF_SCHEMA = 'session-failover.v1';
const HANDOFF_EVENT = 'session_handoff_advisory';
const WALL_HOLD_EVENT = 'autobackoff_hold';
/** The bounded pattern-id shape every producer hold row carries (the router fold's LEDGER_LABEL). */
const WALL_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

/**
 * The cause label a provider-wall receipt records — the advisory's
 * `rate-limit` trigger or a hold's bounded pattern id, the producers'
 * own words — or null when the row is not one of the two receipt
 * kinds. The label feeds the cell's `wallCauses` tally verbatim.
 */
function providerWallCause(row: Record<string, unknown>, event: string | null): string | null {
  if (event === HANDOFF_EVENT) {
    return row['schema'] === HANDOFF_SCHEMA && row['trigger'] === 'rate-limit' ? 'rate-limit' : null;
  }
  if (event === WALL_HOLD_EVENT) {
    const pattern = row['pattern'];
    return typeof pattern === 'string' && WALL_PATTERN.test(pattern) ? pattern : null;
  }
  return null;
}

/**
 * The bounded shape a cross-review reason code takes in the producer's
 * closed vocabulary — lowercase-hyphen labels like `incorrect-logic`.
 * The upstream fold already filters to the twelve recorded codes, but
 * the reasons map is caller-supplied, so the join re-checks the shape
 * the same way the other recorded-label tallies do: off-shape entries
 * are skipped, never recorded raw.
 */
const REVIEW_REASON_CODE = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * The usable reason codes a caller-supplied reject-reasons entry
 * carries — bounded labels only, deduplicated in recorded order. Null
 * or an empty usable list reads as unrecorded: the attempt still
 * counts its `reviewRejects` mark, it just names no recurring code.
 */
function reviewRejectReasonCodes(recorded: readonly string[] | null | undefined): readonly string[] | null {
  if (recorded === null || recorded === undefined) return null;
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const code of recorded) {
    if (codes.length >= 16 || typeof code !== 'string' || !REVIEW_REASON_CODE.test(code) || seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes.length === 0 ? null : codes;
}

function parseJobsLedgerEvents(
  text: string,
  revertedPrKeys?: ReadonlySet<string> | null,
  mergeQueue?: ReadonlyMap<string, MergeQueueEvidence> | null,
  breakagePrKeys?: ReadonlySet<string> | null,
  emptyTags?: ReadonlyMap<string, string> | null,
  reviewRejects?: ReadonlyMap<string, number> | null,
  ciFirstPass?: ReadonlyMap<string, boolean> | null,
  reviewRejectReasons?: ReadonlyMap<string, readonly string[] | null> | null,
): { events: ParsedEvent[]; malformed: number } {
  const events: ParsedEvent[] = [];
  let malformed = 0;
  const usageByJob = new Map<string, number>();
  const launchAtByJob = new Map<string, number>();
  const launchLineByJob = new Map<string, number>();
  const resolvedJobs = new Set<string>();
  const openJobs = new Set<string>();
  // Batch members claimed but not yet launched: member job -> its claim,
  // and session id -> member jobs, so a dead session can close them all.
  const batchClaims = new Map<string, { bid: string; assign: AssignEvent }>();
  const batchMembers = new Map<string, Set<string>>();
  // Newest bounded publish class per job plus the jobs whose station ever
  // reported `pr` — the publish station's own recorded verdict, applied to
  // still-open attempts after the pass. A `pr` class is sticky: once the
  // station reports a pull request, only the reconciler's verdict closes
  // the attempt, whatever a later republish row says.
  const publishClassByJob = new Map<string, string>();
  const publishPrJobs = new Set<string>();
  // Jobs whose recorded empty-tag WHY already landed on an empty close —
  // the tag ledger keeps one verdict per job, so the first recorded empty
  // finish consumes it and a relaunch's repeated empties never
  // double-count the same tag.
  const consumedEmptyTags = new Set<string>();
  // Every launch line per job — launchAtByJob/launchLineByJob keep only
  // the newest for the revert join, while the provider-wall post-pass
  // needs each attempt's era boundary: a receipt belongs to the attempt
  // whose [launch, next launch) window contains its line.
  const launchLinesByJob = new Map<string, number[]>();
  // Provider-wall receipt lines per job with their cause labels,
  // collected in file order for the same post-pass.
  const wallReceiptsByJob = new Map<string, { line: number; cause: string }[]>();
  // Closed outcome emissions awaiting wall attribution: the event, its
  // job, and the launch line that was current when it resolved.
  const wallCandidates: { event: OutcomeEvent; job: string; launchLine: number | null }[] = [];
  // Termination-journal kill stamps per job (epoch ms), collected from the
  // synthesized `job_terminated` rows callers may prepend
  // (fleet/jobs-ledger-dialect.ts terminationOutcomeLedgerRows): the
  // watchdog reap kills and stray-stop reaper audit rows jobs.jsonl never
  // gets a terminal row for. Kept as a list so a kill stamped inside an
  // earlier launch era never closes the attempt that replaced it.
  const terminationKills = new Map<string, number[]>();
  const noteLaunch = (job: string, lineNo: number): void => {
    const list = launchLinesByJob.get(job) ?? [];
    list.push(lineNo);
    launchLinesByJob.set(job, list);
  };
  const trackWallCandidate = (event: OutcomeEvent): void => {
    if (event.state !== 'closed') return;
    wallCandidates.push({ event, job: event.job, launchLine: launchLinesByJob.get(event.job)?.at(-1) ?? null });
  };
  // A termination kill stamped between a job's previous launch and the
  // relaunch now arriving belongs to the attempt being superseded:
  // synthesized rows precede the tail, so the kill stamp is already
  // recorded — close the dead era before its assign is overwritten or
  // the killed attempt never counts. A resolved prior verdict stays
  // authoritative (the job is no longer open), and a kill stamped after
  // this launch belongs to the new era — the post-pass closes it.
  const closeSupersededEra = (job: string, newLaunchAt: number): void => {
    const prevLaunchAt = launchAtByJob.get(job);
    if (prevLaunchAt === undefined || !openJobs.has(job)) return;
    const kills = terminationKills.get(job);
    if (kills === undefined) return;
    if (kills.some((atMs) => atMs > prevLaunchAt && atMs <= newLaunchAt)) closeAttempt(job);
  };
  const lines = text.split(/\r?\n/);
  // PR URL → job claims for the standing-revert and merge-queue joins,
  // built only when the caller supplied either evidence source; null keeps
  // the fold on its in-ledger evidence alone.
  const urlToJob = (revertedPrKeys !== undefined && revertedPrKeys !== null && revertedPrKeys.size > 0)
    || (mergeQueue !== undefined && mergeQueue !== null && mergeQueue.size > 0)
    || (breakagePrKeys !== undefined && breakagePrKeys !== null && breakagePrKeys.size > 0)
    || (reviewRejects !== undefined && reviewRejects !== null && reviewRejects.size > 0)
    || (ciFirstPass !== undefined && ciFirstPass !== null && ciFirstPass.size > 0)
    ? prUrlClaims(lines)
    : null;
  // Newest ledger line carrying positive revert evidence per job id. Every
  // spelling hasRevertEvidence accepts contains 'revert', so the regex
  // keeps this pass from parsing rows that cannot carry the evidence.
  const maxRevertLine = new Map<string, number>();
  for (const [i, line] of lines.entries()) {
    if (!line.trim() || !/revert/i.test(line)) continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      row = value as Record<string, unknown>;
    } catch { continue; }
    const job = ledgerJobId(row);
    if (job === null || !ident(job) || !hasRevertEvidence(row)) continue;
    maxRevertLine.set(job, i);
  }
  const closeAttempt = (job: string, state: 'closed' | 'reverted' = 'closed', launchDeath = false, publishDeath = false): void => {
    openJobs.delete(job);
    const outcome: OutcomeEvent = {
      kind: 'outcome', job, state,
      usage: usageByJob.get(job) ?? null, usageUnit: 'tokens', minutes: null, breakage: 0,
      ...(launchDeath ? { launchDeath: true } : {}),
      ...(publishDeath ? { publishDeath: true } : {}),
    };
    events.push(outcome);
    trackWallCandidate(outcome);
  };
  for (const [lineNo, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let row: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (!value || typeof value !== 'object' || Array.isArray(value)) { malformed += 1; continue; }
      row = value as Record<string, unknown>;
    } catch { malformed += 1; continue; }
    // Node-pool machinery rows are a different producer dialect — see the
    // function doc. Skipping before the event dispatch keeps a
    // session-pool `launch` from counting malformed and a runner `finish`
    // from keying usage on its per-claim id.
    if (isNodePoolLedgerRow(row)) continue;
    const eventName = ledgerEventName(row);
    // Provider-wall receipts are per-job post-hoc cause evidence rows of
    // this same ledger — collected by line for the post-pass era
    // attribution below, before any event dispatch can skip them. Batch
    // session ids are infrastructure and never attempts, matching every
    // other join's job-id rule.
    const wallJob = ledgerJobId(row);
    if (wallJob !== null && ident(wallJob) && !wallJob.startsWith(BATCH_SESSION_PREFIX)) {
      const wallCause = providerWallCause(row, eventName);
      if (wallCause !== null) {
        const receipts = wallReceiptsByJob.get(wallJob) ?? [];
        receipts.push({ line: lineNo, cause: wallCause });
        wallReceiptsByJob.set(wallJob, receipts);
      }
    }
    if (eventName === 'batch_claim') {
      const assign = ledgerAssign(row);
      const bid = row['batch'];
      if (assign !== null && typeof bid === 'string' && bid.length > 0 && bid.length <= 128) {
        batchClaims.set(assign.job, { bid, assign });
        let members = batchMembers.get(bid);
        if (members === undefined) { members = new Set<string>(); batchMembers.set(bid, members); }
        members.add(assign.job);
      }
      continue;
    }
    if (eventName === 'launch') {
      const jobId = ledgerJobId(row);
      const batchSize = row['batch_size'];
      const isBatchSession = jobId !== null && (jobId.startsWith(BATCH_SESSION_PREFIX)
        || batchMembers.has(jobId)
        || (typeof batchSize === 'number' && Number.isFinite(batchSize) && batchSize > 0));
      if (isBatchSession) {
        // The session id is infrastructure: promote each recorded member
        // claim to an attempt stamped at the session's launch.
        const atMs = ledgerAtMs(row);
        if (atMs === null || !Number.isFinite(atMs)) { malformed += 1; continue; }
        const members = batchMembers.get(jobId);
        if (members !== undefined) {
          for (const member of members) {
            const claim = batchClaims.get(member);
            if (claim === undefined || claim.bid !== jobId) continue;
            batchClaims.delete(member);
            closeSupersededEra(member, atMs);
            events.push({ ...claim.assign, atMs });
            launchAtByJob.set(member, atMs);
            launchLineByJob.set(member, lineNo);
            noteLaunch(member, lineNo);
            resolvedJobs.delete(member);
            openJobs.add(member);
          }
        }
        continue;
      }
      const assign = ledgerAssign(row);
      if (assign === null) { malformed += 1; continue; }
      closeSupersededEra(assign.job, assign.atMs);
      events.push(assign);
      launchAtByJob.set(assign.job, assign.atMs);
      launchLineByJob.set(assign.job, lineNo);
      noteLaunch(assign.job, lineNo);
      resolvedJobs.delete(assign.job);
      openJobs.add(assign.job);
      continue;
    }
    if (eventName === 'finish') {
      const job = ledgerJobId(row);
      const usage = finiteNumber(row['tokens_total']);
      if (job !== null && ident(job)) {
        if (usage !== null) usageByJob.set(job, usage);
        // A finish whose diff check recorded empty:true is the attempt's own
        // death certificate: nothing publishable means no PR can ever carry a
        // reconciler verdict, so the open assign resolves as a closed
        // non-merge now instead of waiting out the censor horizon. The row's
        // tokens_total is the attempt's recorded spend — an empty run still
        // burned allowance, so the outcome carries it rather than null. Only
        // the explicit boolean closes: an absent or false `empty` is
        // unmeasured or non-empty, and pool_error/failure_class can ride a
        // finish whose diff still publishes.
        if (row['empty'] === true && openJobs.has(job)) {
          openJobs.delete(job);
          // Only the infrastructure failure class names a dead finish:
          // no_diff is a healthy no-op and unknown is a capture gap, so
          // neither earns the emptyFailures count (classify_empty's own
          // lane-penalty rule).
          const emptyFailure = ledgerEmptyFailureKind(row) === 'error';
          // The fleet's post-hoc WHY tag (job.empty-tag.v1 rows the caller
          // folded from metrics/empty-tags.jsonl) names what the empty
          // finish hit: `pool_cap` is a recorded quota death counted beside
          // the class-derived failures, while `already_done` and
          // `no_change_needed` record a healthy no-op — evidence, never a
          // pattern. `blocked` and `unknown` name causes this fold does not
          // pattern on, and a missing or foreign tag leaves both flags
          // unset — unknown stays unknown.
          let poolCap = false;
          let emptyNoop = false;
          if (emptyTags !== undefined && emptyTags !== null && !consumedEmptyTags.has(job)) {
            const tag = emptyTags.get(job);
            if (tag !== undefined) {
              consumedEmptyTags.add(job);
              poolCap = tag === 'pool_cap';
              emptyNoop = tag === 'already_done' || tag === 'no_change_needed';
            }
          }
          // The finish row's own recorded cause — dispatchd's
          // classify_empty_failure label naming why the empty diff
          // happened (provider wall, sandbox denial, missing tool,
          // launch timeout, exit-status capture gap or the residual
          // nonzero-exit bucket). It rides the same close as the
          // class-derived flags, so a relaunch's repeated empties
          // count each attempt's own recorded cause — no consume-once
          // rule like the per-job post-hoc tag.
          const emptyCause = ledgerEmptyCause(row);
          const emptyOutcome: OutcomeEvent = {
            kind: 'outcome', job, state: 'closed',
            usage, usageUnit: 'tokens', minutes: null, breakage: 0,
            ...(emptyFailure ? { emptyFailure: true } : {}),
            ...(poolCap ? { poolCap: true } : {}),
            ...(emptyNoop ? { emptyNoop: true } : {}),
            ...(emptyCause !== null ? { emptyCause } : {}),
          };
          events.push(emptyOutcome);
          trackWallCandidate(emptyOutcome);
        }
      }
      continue;
    }
    if (eventName === 'task_outcome') {
      // A reaped member on a requeue word never publishes: its attempt is
      // dead. done/skipped members still publish — leave them for the
      // reconciler verdict.
      const outcome = row['outcome'];
      const job = ledgerJobId(row);
      if (typeof outcome === 'string' && BATCH_RETRY_OUTCOMES.has(outcome)
        && job !== null && ident(job) && openJobs.has(job)) closeAttempt(job);
      continue;
    }
    if (eventName === TERMINATION_ROW_EVENT) {
      // A synthesized termination row is evidence, not a lifecycle event:
      // record the kill's stamp for the post-pass era check and let the
      // row itself resolve nothing here — a recorded jobs.jsonl verdict
      // for the same job stays authoritative exactly like every other
      // synthesized-evidence consumer orders it.
      const job = ledgerJobId(row);
      const atMs = ledgerAtMs(row);
      if (job !== null && ident(job) && atMs !== null && Number.isFinite(atMs)) {
        const kills = terminationKills.get(job) ?? [];
        kills.push(atMs);
        terminationKills.set(job, kills);
      }
      continue;
    }
    if (eventName === 'launch_failed' || eventName === 'launch_terminal') {
      const job = ledgerJobId(row);
      if (job !== null) {
        // Every recorded dead launch is launch-death evidence — retry and
        // give_up actions alike: the attempt died before producing
        // anything, and a requeued relaunch counts as a fresh attempt.
        if (ident(job) && openJobs.has(job)) closeAttempt(job, 'closed', true);
        // A dead session id closes every member attempt it launched.
        const members = batchMembers.get(job);
        if (members !== undefined) {
          for (const member of members) if (openJobs.has(member)) closeAttempt(member, 'closed', true);
        }
      }
      continue;
    }
    const phase = ledgerPhase(row);
    const lifecycle = ledgerLifecycleEvent(row, phase);
    const state = ledgerOutcomeState(row, lifecycle, phase);
    // The publish station's verdict rides publish-shaped rows — reap-one.sh
    // writes `class` on its publish row and PUBLISHED-phase rows carry the
    // same field when they record one. Keep the newest bounded class per
    // job for the post-pass; reconciler verdict rows resolve their own job
    // below, so a class recorded here can never outrank a real verdict.
    if (lifecycle === 'publish') {
      const pubJob = ledgerJobId(row);
      const pubClass = row['class'];
      if (pubJob !== null && ident(pubJob) && typeof pubClass === 'string' && PUBLISH_CLASS.test(pubClass)) {
        publishClassByJob.set(pubJob, pubClass);
        if (pubClass === 'pr') publishPrJobs.add(pubJob);
      }
    }
    if (state !== 'MERGED' && state !== 'CLOSED') continue;
    const job = ledgerJobId(row);
    if (job === null || !ident(job) || resolvedJobs.has(job)) continue;
    resolvedJobs.add(job);
    openJobs.delete(job);
    const atMs = ledgerEventTs(row, phase);
    const launchAt = launchAtByJob.get(job);
    const minutes = atMs !== null && launchAt !== undefined && atMs > launchAt ? (atMs - launchAt) / 60_000 : null;
    // A recorded revert at or after this verdict line means the merge did
    // not hold: the attempt resolves as reverted — a failed attempt that
    // still spent its recorded usage — never as a held merge. Revert
    // evidence older than the verdict belongs to an earlier merge era and
    // leaves this one standing.
    // The standing revert-outcomes join marks only through this verdict
    // row's own unambiguous PR claim: urlToJob.get(u) === job means the
    // job is the URL's single claimant, so a reverted pull can never mark
    // a foreign or contested merge — and because the claim names this
    // verdict's own PR, a relaunch's merge of a different PR stays held
    // exactly like the in-ledger era rule.
    let prReverted = false;
    let mergeDirty = false;
    let mergeFixup = false;
    let brokeMain = false;
    let reviewReject = false;
    let reviewRejectCodes: readonly string[] | null = null;
    let ciVerdict: boolean | undefined;
    if (urlToJob !== null) {
      const verdictUrl = rowPrUrl(row);
      if (verdictUrl !== null && urlToJob.get(verdictUrl) === job) {
        const key = pullRequestKey(verdictUrl);
        if (key !== null) {
          // The merge queue's own recorded CI verdict for this pull
          // request — resolved upstream by foldMergeEventsCiFirstPass
          // under the same unambiguous-claim rule the friction flags
          // follow, so a contested or foreign claim never borrows it.
          // State-independent like the friction flags: a merged,
          // closed or reverted attempt's pull request went through the
          // same recorded checks.
          ciVerdict = ciFirstPass?.get(key);
          prReverted = revertedPrKeys?.has(key) === true;
          // Breakage is a property of a merge: only a MERGED verdict can
          // carry it, so a CLOSED row whose URL happens to name a recorded
          // culprit never counts one.
          brokeMain = state === 'MERGED' && breakagePrKeys?.has(key) === true;
          const queue = mergeQueue?.get(key);
          if (queue !== undefined) {
            // Only unambiguous merge friction counts: recorded conflicts,
            // recuts or a conflict block are dirty evidence; required-check
            // failures and failed retries are fix-up evidence. Flakes,
            // unrelated checks and pending states stay out.
            mergeDirty = queue.conflicts > 0 || queue.recuts > 0 || queue.blocked_reasons.includes('conflict');
            mergeFixup = queue.required_check_failures > 0 || queue.retry_failures > 0;
          }
          // A closed-unmerged verdict whose own PR's newest recorded
          // cross-review verdict is `reject` stamped at or before the
          // verdict's own timestamp is the fleet's review-bounce
          // failure: the pull request drew independent rejection and
          // then closed without merging — the named cause the generic
          // `closed` state cannot tell from an operator close. The
          // stamp orders causality the same way the revert join does:
          // a reject recorded after the close cannot have caused it,
          // an undated verdict (atMs null) orders nothing and never
          // joins, and approve/failed/skipped newest verdicts are
          // absent from the map upstream. Only CLOSED verdicts count —
          // a MERGED verdict that later reverted is a different
          // failure, and a merge that landed after review iteration
          // is not a failure at all.
          if (state === 'CLOSED' && atMs !== null) {
            const rejectAt = reviewRejects?.get(key);
            reviewReject = rejectAt !== undefined && rejectAt <= atMs;
            // The same reject verdict's own recorded reason codes ride
            // the stamp: they name which objection keeps bouncing this
            // cell's pull requests, filtered to bounded labels the way
            // every other caller-supplied cause label is. Absent or
            // unusable codes leave the mark but name no recurring code.
            if (reviewReject) reviewRejectCodes = reviewRejectReasonCodes(reviewRejectReasons?.get(key));
          }
        }
      }
    }
    const heldMerge = state === 'MERGED' && !prReverted && (maxRevertLine.get(job) ?? -1) < lineNo;
    const verdict: OutcomeEvent = {
      kind: 'outcome', job,
      state: state === 'MERGED' ? (heldMerge ? 'merged' : 'reverted') : 'closed',
      usage: usageByJob.get(job) ?? null,
      usageUnit: 'tokens',
      minutes, breakage: brokeMain ? 1 : 0,
      mergeDirty, mergeFixup,
      ...(reviewReject ? { reviewReject: true } : {}),
      ...(reviewRejectCodes !== null ? { reviewRejectReasons: reviewRejectCodes } : {}),
      ...(ciVerdict !== undefined ? { ciFirstPass: ciVerdict } : {}),
    };
    events.push(verdict);
    trackWallCandidate(verdict);
  }
  // An attempt still open whose job carries revert evidence recorded after
  // its own launch produced a merge that did not hold — close it as
  // reverted rather than leaving it for the censor horizon. Evidence from
  // before the launch belongs to an earlier attempt era and does not
  // close this one.
  for (const job of openJobs) {
    const launchLine = launchLineByJob.get(job);
    const revertLine = maxRevertLine.get(job);
    if (launchLine === undefined || revertLine === undefined || revertLine < launchLine) continue;
    closeAttempt(job, 'reverted');
  }
  // The publish station's recorded verdict is the attempt's own answer to
  // "did the finished work become a pull request". An attempt still open
  // whose newest publish class is a recorded non-PR disposition resolves
  // as a publish death — a recorded failure carrying its recorded spend —
  // instead of waiting out the censor horizon or staying pending forever.
  // A recorded `pr` class vetoes the close: the station already reported a
  // pull request, so only the reconciler's verdict may resolve the
  // attempt. `unknown` and foreign labels record no disposition; among
  // non-PR classes the newest wins, and a relaunch is a fresh assign
  // exactly like every other requeue.
  for (const job of openJobs) {
    if (publishPrJobs.has(job)) continue;
    const pubClass = publishClassByJob.get(job);
    if (pubClass === undefined || !ledgerPublishDeathClass(pubClass)) continue;
    closeAttempt(job, 'closed', false, true);
  }
  // A job the fleet's termination journals recorded killed — the
  // watchdog's REAP verdict, a stray-stop reaper SIGKILL past the stuck
  // bar, or a ghost close for a process that died before writing finish
  // evidence — never reaches a terminal jobs.jsonl row, so without the
  // synthesized `job_terminated` rows callers may prepend its attempt
  // would wait out the censor horizon or stay pending forever. A kill
  // stamped after the attempt's own launch closes it as an unexplained
  // non-merge — the same `closed` state every other recorded death
  // resolves to; a kill stamped at or before the launch belongs to an
  // earlier era and proves nothing about this attempt, so the job stays
  // open for its real verdict or the censor. Running before the wall
  // post-pass lets a recorded provider-wall receipt still name the cause.
  for (const job of openJobs) {
    const launchAt = launchAtByJob.get(job);
    const kills = terminationKills.get(job);
    if (launchAt === undefined || kills === undefined) continue;
    if (!kills.some((atMs) => atMs > launchAt)) continue;
    closeAttempt(job);
  }
  // Provider-wall receipts are per-job post-hoc evidence: the
  // session-handoff advisory and the autobackoff scanners write them
  // after the run ends, so a receipt cannot be ordered against the
  // terminal stamp the way the revert and standing-key joins order
  // theirs. Attribution is by attempt era instead — a receipt belongs
  // to the attempt whose launch window contains its line: the launch
  // that opened the attempt through the line before the job's next
  // launch. That covers the post-resolution receipt the scanners
  // write after the close lands, while a receipt recorded before the
  // attempt's launch or inside a later attempt's window stays with
  // that era. Only closed attempts can be wall deaths — a merged or
  // reverted attempt keeps its verdict because a wall during shipped
  // work is episode evidence — and each walled attempt takes the
  // newest in-era receipt's cause label for the cell's `wallCauses`
  // tally.
  for (const { event, job, launchLine } of wallCandidates) {
    if (launchLine === null) continue;
    const launches = launchLinesByJob.get(job);
    const receipts = wallReceiptsByJob.get(job);
    if (launches === undefined || receipts === undefined) continue;
    const nextLaunch = launches.find((line) => line > launchLine);
    let cause: string | null = null;
    for (const receipt of receipts) {
      if (receipt.line < launchLine) continue;
      if (nextLaunch !== undefined && receipt.line >= nextLaunch) break;
      cause = receipt.cause;
    }
    if (cause === null) continue;
    event.wallDeath = true;
    event.wallCause = cause;
  }
  return { events, malformed };
}

/**
 * Learn from the two evidence sources the fleet actually writes: the dispatch
 * event log's ASSIGN/OUTCOME dialect and the jobs ledger's launch/finish/
 * reconciler rows. Either text may be null when its file was unreadable; a
 * null source contributes nothing. Events fold in the order given.
 *
 * `revertedPrKeys` is the optional standing revert set (`owner/repo#n`)
 * `improve/reverted.ts revertedPrKeys()` resolves — the outcome ledger,
 * cloud tasks, the `improve/revert-outcomes.jsonl` scan detections
 * (`phm fleet reverts --record`), post-merge observations and the
 * authority ledger's revert:landed evidence.
 * When supplied, a MERGED verdict whose own PR URL is unambiguously claimed
 * by its job and whose key stands reverted resolves `reverted`, the same
 * discount in-ledger revert evidence applies; absent, empty or unmatched
 * keys change nothing, so git-only reverts the jobs ledger never wrote
 * still count against the cell instead of reading as held merges.
 *
 * `mergeQueue` is the optional per-PR merge-queue evidence map
 * (`owner/repo#n` → MergeQueueEvidence) `foldMergeEvents` produces from
 * `metrics/merge-events.jsonl`. When supplied, each verdict's own
 * unambiguously claimed PR contributes its recorded friction to the
 * attempt's `mergeDirty`/`mergeFixup` flags, which the fold adds to the
 * cell's `dirty`/`fixups` counts — the evidence the dirty and fixup
 * improvement patterns read. Absent, empty or unmatched evidence changes
 * nothing.
 *
 * `breakagePrKeys` is the optional standing set (`owner/repo#n`) of PRs a
 * red-master incident recorded as the culprit, resolved from
 * `metrics/red-master.jsonl` by `redMasterBreakageKeys`
 * (improve/merge-bisect-backlog.ts). When supplied, a MERGED verdict whose
 * own PR URL is unambiguously claimed by its job and whose key stands in
 * the set resolves with `breakage: 1` — the merge broke the default
 * branch, the failure mode a fix-forward resolution leaves invisible to
 * the reverted join. The flag is additive like the friction flags: the
 * attempt keeps its state and merge count while the cell's `breakages`
 * total and the held-merge `goodMerges` exclusion finally see it. Absent,
 * empty or unmatched keys change nothing.
 *
 * `emptyTags` is the optional per-job WHY-tag map (`jobId` → tag word)
 * `foldEmptyTags` produces from `metrics/empty-tags.jsonl` — the fleet's
 * post-hoc triage of jobs that ended empty. When supplied, an `empty:
 * true` finish close whose job carries a recorded `pool_cap` tag resolves
 * with `poolCap`, counted in the cell's `poolCaps` and read by the
 * `pool-cap` improvement pattern — a quota death the class-derived
 * `emptyFailures` count cannot name — while `already_done`/
 * `no_change_needed` tags resolve with `emptyNoop`, counted in the
 * cell's `emptyNoops` evidence. The tag is consumed by the job's first
 * recorded empty close; `blocked`, `unknown` and foreign tags set
 * neither flag. Absent, empty or unmatched tags change nothing, so
 * callers that never read the tags ledger fold exactly as before.
 *
 * `reviewRejects` is the optional per-PR newest-reject map (`owner/repo#n`
 * → reject verdict's epoch ms) `foldCrossReviewRejects` produces from
 * `fleet/cross-review.jsonl` — the fleet's journal of independent
 * cross-review verdicts on every pull request. When supplied, a CLOSED
 * verdict whose own PR URL is unambiguously claimed by its job and
 * whose key's newest recorded cross-review verdict was `reject` stamped
 * at or before the close resolves with `reviewReject`, counted in the
 * cell's `reviewRejects` and read by the `review-reject` improvement
 * pattern — the review-bounce failure the generic `closed` state
 * cannot name. The stamp orders causality the same way the revert join
 * does: a reject recorded after the close cannot have caused it, an
 * undated verdict orders nothing, MERGED verdicts never count (a merge
 * that landed after review iteration is not a failure), and
 * approve/failed/skipped newest verdicts are absent from the map
 * upstream. Absent, empty or unmatched evidence changes nothing.
 *
 * `reviewRejectReasons` is the companion per-PR reason-code map
 * (`owner/repo#n` → the reject verdict's recorded codes or null)
 * `foldCrossReviewRejectEvidence` produces from the same
 * `fleet/cross-review.jsonl` tail — the reviewer's own closed-
 * vocabulary labels on the same newest `reject` verdicts
 * `reviewRejects` stamps. When supplied, an attempt that resolves
 * with `reviewReject` also carries the verdict's usable codes —
 * bounded labels only, deduplicated — tallied in the cell's
 * `reviewRejectReasons` and named by the `review-reject` improvement
 * job's task, so the recurring fix family (a logic defect, a missing
 * test bar, an out-of-scope ask) is evidence the job text can point
 * at instead of a generic "review keeps refusing". The map is only
 * read where the stamp join already fired: it never marks an attempt
 * on its own, an unrecorded or unusable code list leaves the mark
 * but names nothing, and absent evidence changes nothing.
 *
 * `ciFirstPass` is the optional per-PR resolved CI verdict map
 * (`owner/repo#n` → boolean) `foldMergeEventsCiFirstPass` produces
 * from `metrics/merge-events.jsonl` — the merge queue's own record of
 * each watched pull request's check observations, the same verdict the
 * router outcome fold applies to `outcome.ci_first_pass`. Only
 * resolved verdicts appear upstream: a recorded check failure reads
 * false, a clean `checks_passed` boundary on uncut, retry-free,
 * recut-free coverage reads true, and absent, truncated or unproven
 * coverage has no entry — unknown stays unknown. A verdict whose own
 * PR URL is unambiguously claimed by its job resolves with the
 * attempt's `ciFirstPass` flag regardless of merge state — merged,
 * closed and reverted attempts' pull requests all went through the
 * same recorded checks — counted in the cell's `ciFirstPassKnown` and
 * `ciFirstPasses` tallies and read by the `ci-failure` improvement
 * pattern when recorded first-pass failures recur. Verdicts the
 * merge-queue friction flags cannot see join here: unrelated check
 * failures count a failed first pass, and clean passes give the cell
 * its only positive CI evidence. Absent, empty or unmatched evidence
 * changes nothing — `ciFirstPassRate` stays null, never a zeroed
 * guess.
 */
export function learnFleetOutcomes(
  dispatchLog: string | null,
  jobsLedger: string | null,
  censor?: CensorOptions,
  revertedPrKeys?: ReadonlySet<string> | null,
  mergeQueue?: ReadonlyMap<string, MergeQueueEvidence> | null,
  breakagePrKeys?: ReadonlySet<string> | null,
  emptyTags?: ReadonlyMap<string, string> | null,
  reviewRejects?: ReadonlyMap<string, number> | null,
  ciFirstPass?: ReadonlyMap<string, boolean> | null,
  reviewRejectReasons?: ReadonlyMap<string, readonly string[] | null> | null,
): OutcomeLearning {
  const dispatch = dispatchLog === null
    ? { events: [] as ParsedEvent[], malformed: 0 }
    : parseEvents(dispatchLog);
  const ledger = jobsLedger === null
    ? { events: [] as ParsedEvent[], malformed: 0 }
    : parseJobsLedgerEvents(jobsLedger, revertedPrKeys, mergeQueue, breakagePrKeys, emptyTags, reviewRejects, ciFirstPass, reviewRejectReasons);
  return fold([...dispatch.events, ...ledger.events], dispatch.malformed + ledger.malformed, censor);
}

function stableId(parts: readonly string[]): string {
  let hash = 0x811c9dc5;
  const text = parts.join('|');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Recorded `failure_reason` labels that name a distinct fixable cause
 * and may drive the `empty-cause` improvement pattern. The residual
 * `agent_exit_nonzero` bucket is excluded: it is the generic
 * nonzero-exit-with-empty-diff remainder the class-derived
 * `emptyFailures` count and the `empty-failure` pattern already
 * cover, so patterning on it would re-report the same evidence under
 * a second name. Every other recorded label — the `provider_*`
 * family, `sandbox_denied`, `tool_missing`, `launch_timeout`,
 * `exit_status_missing` and any bounded label a future producer
 * adds — names a cause worth its own investigation, including the
 * `unknown`-class finishes `emptyFailures` deliberately skips.
 */
const EMPTY_CAUSE_PATTERN_EXCLUDED: ReadonlySet<string> = new Set(['agent_exit_nonzero']);

/**
 * The cell's dominant pattern-eligible recorded empty-finish cause —
 * the first tally entry outside EMPTY_CAUSE_PATTERN_EXCLUDED, which
 * the count-descending/label-ascending sort makes the highest-count
 * eligible label. Null when the cell recorded no causes or only the
 * generic residual bucket.
 */
function dominantEmptyCause(cell: OutcomeCellView): { reason: string; count: number } | null {
  if (cell.failureReasons === null) return null;
  for (const entry of cell.failureReasons) {
    if (!EMPTY_CAUSE_PATTERN_EXCLUDED.has(entry.reason)) return entry;
  }
  return null;
}

/** Plain-words rendering of a recorded cause label for titles and tasks. */
function emptyCauseWords(reason: string): string {
  return reason.replace(/_/g, ' ');
}

/** The fix direction a recurring recorded cause implies, by label family. */
function emptyCauseGuidance(reason: string): string {
  if (reason === 'exit_status_missing') {
    return 'The exit status was never recorded — the launch wrapper\'s exit capture is what to fix, since every exit-code signal built on these runs reads the same gap.';
  }
  if (reason.startsWith('provider_')) {
    return 'The recorded cause names a provider-side failure — check the seat\'s quota posture, auth session and reset timing, then find what keeps pushing this cell into it.';
  }
  if (reason === 'sandbox_denied') {
    return 'The sandbox refused the run — check the seat\'s permissions and sandbox profile for what these jobs needed.';
  }
  if (reason === 'tool_missing') {
    return 'The run could not find a tool it needed — check the seat\'s environment and toolchain for what these jobs invoke.';
  }
  if (reason === 'launch_timeout') {
    return 'The launch hit its timeout budget — check whether this work needs a longer budget or a smaller scope.';
  }
  return 'Find what those jobs hit and fix the launch path or prompt that sends them there.';
}

function patternRate(cell: OutcomeCellView, pattern: ImprovementPattern): number {
  switch (pattern) {
    case 'breakage': return cell.breakageRate;
    case 'revert': return cell.attempts > 0 ? cell.reverted / cell.attempts : 0;
    case 'dirty': return cell.dirtyRate;
    case 'fixup': return cell.fixupRate;
    case 'empty-failure': return cell.emptyFailureRate;
    case 'launch-death': return cell.launchDeathRate;
    case 'publish-death': return cell.publishDeathRate;
    case 'pool-cap': return cell.poolCapRate;
    case 'provider-wall': return cell.wallDeathRate;
    case 'empty-cause': {
      const cause = dominantEmptyCause(cell);
      return cause !== null && cell.attempts > 0 ? cause.count / cell.attempts : 0;
    }
    case 'review-reject': return cell.reviewRejectRate;
    case 'ci-failure':
      return cell.ciFirstPassKnown > 0
        ? (cell.ciFirstPassKnown - cell.ciFirstPasses) / cell.ciFirstPassKnown
        : 0;
    case 'low-merge': return 1 - cell.goodMergeRate;
    case 'slow-merge': return cell.meanMinutesToMerge ?? 0;
    default: {
      const neverPattern: never = pattern;
      return neverPattern;
    }
  }
}

function patternCopy(cell: OutcomeCellView, pattern: ImprovementPattern, mergeBaselineMinutes?: number): { title: string; task: string } {
  const who = `${resourceWords(cell.resource)} (${modelWords(cell.model)})`;
  const where = `${cell.repo} ${cell.jobType} jobs`;
  switch (pattern) {
    case 'breakage':
      return {
        title: `Stop main breakage from ${who} on ${where}`,
        task: `${who} broke main on ${cell.breakages} of ${cell.attempts} ${where}. Find what those jobs changed and add a regression check that fails before merge.`,
      };
    case 'revert':
      return {
        title: `Stop the reverted merges from ${who} on ${where}`,
        task: `${who} had ${cell.reverted} of ${cell.attempts} ${where} merges reverted — work that shipped and then did not hold. Find what those jobs changed and why each merge was undone, and add the check that keeps the next merge standing.`,
      };
    case 'dirty':
      return {
        title: `Clear the dirty pull requests from ${who} on ${where}`,
        task: `${who} recorded ${cell.dirty} dirty or merge-conflicted pull requests across ${cell.attempts} ${where}. Find the repeated conflict and make the next attempt land cleanly.`,
      };
    case 'fixup':
      return {
        title: `Catch the fix-ups ${who} needs on ${where}`,
        task: `${who} needed a fix-up on ${cell.fixups} of ${cell.attempts} ${where}. Add the check that should have caught that before the pull request opened.`,
      };
    case 'empty-failure':
      return {
        title: `Stop the empty finishes from ${who} on ${where}`,
        task: `${who} finished ${cell.emptyFailures} of ${cell.attempts} ${where} on an infrastructure failure with an empty diff — the run produced nothing publishable. Find what those jobs hit and fix the launch path or prompt that sends them there.`,
      };
    case 'launch-death':
      return {
        title: `Stop the dead launches from ${who} on ${where}`,
        task: `${who} lost ${cell.launchDeaths} of ${cell.attempts} ${where} launches before a run could produce anything. Find why those launches died and fix the spawn path or retry policy that keeps losing them.`,
      };
    case 'publish-death':
      return {
        title: `Stop the publish-station deaths from ${who} on ${where}`,
        task: `${who} lost ${cell.publishDeaths} of ${cell.attempts} ${where} attempts at the publish station — the station recorded a non-PR verdict (empty, archived, denied or a gate abort) so no pull request ever opened. Find what those jobs hit at publish and fix the gate or the work that keeps dying there.`,
      };
    case 'pool-cap':
      return {
        title: `Stop the pool-cap empty finishes from ${who} on ${where}`,
        task: `${who} finished ${cell.poolCaps} of ${cell.attempts} ${where} empty with the fleet's recorded cause "model limit or quota" — each run spent its allowance and produced nothing publishable. Check the seat's quota posture and reset timing before assigning this cell more work, and find what keeps pushing it past the cap.`,
      };
    case 'provider-wall': {
      const causes = cell.wallCauses ?? [];
      const causePhrase = causes.length === 0 ? ''
        : ` — recorded causes: ${causes.slice(0, 3).map((cause) => `${cause.cause} (${cause.count})`).join(', ')}`;
      return {
        title: `Stop the provider-wall deaths from ${who} on ${where}`,
        task: `${who} lost ${cell.wallDeaths} of ${cell.attempts} ${where} attempts to recorded provider walls${causePhrase} — each run hit a usage limit, quota or auth wall the fleet's scanners confirmed. Check the seat's quota posture, credential state and provider limits before assigning this cell more work, and find what keeps driving it into the wall.`,
      };
    }
    case 'empty-cause': {
      const cause = dominantEmptyCause(cell);
      const reason = cause?.reason ?? '';
      const tally = cell.failureReasons !== null && cell.failureReasons.length > 1
        ? ` The cell's other recorded causes: ${cell.failureReasons.map((entry) => `${entry.reason} (${entry.count})`).join(', ')}.`
        : '';
      return {
        title: `Stop the ${emptyCauseWords(reason)} empty finishes from ${who} on ${where}`,
        task: `${who} finished ${cause?.count ?? 0} of ${cell.attempts} ${where} empty with the fleet's recorded cause "${reason}" — the finish row's own classification, not a post-hoc guess.${tally} ${emptyCauseGuidance(reason)}`,
      };
    }
    case 'review-reject': {
      const reasons = cell.reviewRejectReasons ?? [];
      const reasonPhrase = reasons.length === 0 ? ''
        : ` — recorded review reasons: ${reasons.slice(0, 3).map((reason) => `${reason.reason} (${reason.count})`).join(', ')}`;
      return {
        title: `Stop the review-rejected closes from ${who} on ${where}`,
        task: `${who} closed ${cell.reviewRejects} of ${cell.attempts} ${where} unmerged after the fleet's recorded cross-review verdict rejected the pull request${reasonPhrase} — each named pull request drew independent rejection and then closed without merging. Find what those jobs changed that review keeps refusing — the prompt's scope or test bar, a repo convention the brief never states, or a systematic mismatch between the ask and the diff — and add the check that catches it before the pull request opens.`,
      };
    }
    case 'ci-failure': {
      const fails = cell.ciFirstPassKnown - cell.ciFirstPasses;
      return {
        title: `Stop the first-pass CI failures from ${who} on ${where}`,
        task: `${who} recorded ${fails} of ${cell.ciFirstPassKnown} ${where} pull requests whose merge-queue checks went red at least once — the merge queue's own check observations, including failures on pull requests that never merged. Find what those jobs changed that CI keeps catching after the fact — a missing local check, a repo convention the brief never states, or work that only fails under the real pipeline — and add the check that catches it before the pull request opens.`,
      };
    }
    case 'low-merge':
      return {
        title: `Raise the merge rate of ${who} on ${where}`,
        task: `${who} merged without breaking main on ${cell.goodMerges} of ${cell.attempts} ${where}. Find the repeated miss and add a check that makes the next attempt ship.`,
      };
    case 'slow-merge': {
      const mean = cell.meanMinutesToMerge === null ? 'unknown' : `${Math.round(cell.meanMinutesToMerge)} min`;
      const baseline = mergeBaselineMinutes === undefined ? 'its job type\'s fleet average' : `the ${Math.round(mergeBaselineMinutes)} min ${cell.jobType} fleet baseline`;
      return {
        title: `Speed up the slow merges from ${who} on ${where}`,
        task: `${who} merged ${cell.merges} of ${cell.attempts} ${where} at a mean ${mean} to merge — several times ${baseline}. The work ships but lands far slower than the fleet's own recorded pace for this job type. Find where the time goes — queue waits, review rounds, CI retries, oversized diffs — and add the check or scope fix that brings the next merge in at the fleet's pace.`,
      };
    }
    default: {
      const neverPattern: never = pattern;
      return neverPattern;
    }
  }
}

function recurringPatterns(cell: OutcomeCellView): ImprovementPattern[] {
  const failures = cell.attempts - cell.goodMerges;
  const patterns: ImprovementPattern[] = [];
  if (cell.breakages >= RECURRING_FAILURES) patterns.push('breakage');
  if (cell.reverted >= RECURRING_FAILURES) patterns.push('revert');
  if (cell.dirty >= RECURRING_FAILURES) patterns.push('dirty');
  if (cell.fixups >= RECURRING_FAILURES) patterns.push('fixup');
  if (cell.emptyFailures >= RECURRING_FAILURES) patterns.push('empty-failure');
  if (cell.launchDeaths >= RECURRING_FAILURES) patterns.push('launch-death');
  if (cell.publishDeaths >= RECURRING_FAILURES) patterns.push('publish-death');
  if (cell.poolCaps >= RECURRING_FAILURES) patterns.push('pool-cap');
  if (cell.wallDeaths >= RECURRING_FAILURES) patterns.push('provider-wall');
  const emptyCause = dominantEmptyCause(cell);
  if (emptyCause !== null && emptyCause.count >= RECURRING_FAILURES) patterns.push('empty-cause');
  if (cell.reviewRejects >= RECURRING_FAILURES) patterns.push('review-reject');
  if (cell.ciFirstPassKnown - cell.ciFirstPasses >= RECURRING_FAILURES) patterns.push('ci-failure');
  if (failures >= RECURRING_FAILURES && cell.goodMerges * 2 < cell.attempts) patterns.push('low-merge');
  return patterns;
}

/**
 * Per-job-type merge-latency baseline: the merges-weighted mean of each
 * cell's recorded meanMinutesToMerge inside one job type. A job type with
 * no timed merges contributes no baseline — unknown stays unknown, and a
 * lone cell can never flag itself against its own mean. `merges` weights
 * the mean even though the latency itself was timed on a subset: the
 * view exposes no timed-merge count, so recorded merges are the honest
 * volume proxy.
 */
function mergeLatencyBaselines(cells: readonly OutcomeCellView[]): ReadonlyMap<string, number> {
  const sums = new Map<string, { minutes: number; merges: number }>();
  for (const cell of cells) {
    if (cell.meanMinutesToMerge === null || cell.merges <= 0) continue;
    const entry = sums.get(cell.jobType) ?? { minutes: 0, merges: 0 };
    entry.minutes += cell.meanMinutesToMerge * cell.merges;
    entry.merges += cell.merges;
    sums.set(cell.jobType, entry);
  }
  const out = new Map<string, number>();
  for (const [jobType, entry] of sums) {
    if (entry.merges > 0) out.set(jobType, entry.minutes / entry.merges);
  }
  return out;
}

export function improvementJobs(learning: OutcomeLearning): ImprovementJob[] {
  const jobs: ImprovementJob[] = [];
  const mergeBaselines = mergeLatencyBaselines(learning.cells);
  for (const cell of learning.cells) {
    for (const pattern of recurringPatterns(cell)) {
      const copy = patternCopy(cell, pattern);
      jobs.push({
        id: `improve-${stableId([pattern, cell.resource, cell.model, cell.jobType, cell.repo])}`,
        repo: cell.repo,
        jobType: cell.jobType,
        pattern,
        resource: cell.resource,
        model: cell.model,
        title: copy.title,
        task: copy.task,
        attempts: cell.attempts,
        rate: patternRate(cell, pattern),
      });
    }
    // 'slow-merge' is the one efficiency pattern: it reads the recorded
    // merge latency against the job type's own fleet baseline rather than
    // a failure count, so it cannot ride recurringPatterns' per-cell bar.
    const baseline = mergeBaselines.get(cell.jobType);
    if (baseline !== undefined && cell.meanMinutesToMerge !== null
        && cell.merges >= SLOW_MERGE_MIN_MERGES
        && cell.meanMinutesToMerge >= SLOW_MERGE_RATIO * baseline) {
      const copy = patternCopy(cell, 'slow-merge', baseline);
      jobs.push({
        id: `improve-${stableId(['slow-merge', cell.resource, cell.model, cell.jobType, cell.repo])}`,
        repo: cell.repo,
        jobType: cell.jobType,
        pattern: 'slow-merge',
        resource: cell.resource,
        model: cell.model,
        title: copy.title,
        task: copy.task,
        attempts: cell.attempts,
        rate: patternRate(cell, 'slow-merge'),
      });
    }
  }
  // Pattern severity stays primary (PATTERN_ORDER), but within one pattern
  // the recurring instances rank by their observed rate — the failure
  // share for the failure patterns, mean merge minutes for slow-merge —
  // then by attempt volume, so
  // the fleet's most consistently broken cell surfaces ahead of a marginal
  // one that happened to sort first alphabetically. `phm fleet outcomes`
  // reads the same order the backlog's bounded top-N selection does, so a
  // severe recurring failure is never crowded out by a milder sibling.
  return jobs.sort((a, b) => PATTERN_ORDER[a.pattern] - PATTERN_ORDER[b.pattern]
    || b.rate - a.rate || b.attempts - a.attempts
    || a.resource.localeCompare(b.resource) || a.model.localeCompare(b.model) || a.repo.localeCompare(b.repo));
}

export function outcomeLearningView(learning: OutcomeLearning): OutcomeLearningView {
  return {
    schema: OUTCOME_LEARNING_SCHEMA,
    finished: learning.finished,
    malformed: learning.malformed,
    cells: [...learning.cells],
    improvementJobs: improvementJobs(learning),
  };
}

function evidenceFor(learning: OutcomeLearning, resource: string, model: string, jobType: string, repo: string): OutcomeCellView {
  const exact = learning.cells.find((cell) =>
    cell.resource === resource && cell.model === model && cell.jobType === jobType && cell.repo === repo);
  if (exact && exact.attempts > 0) return exact;
  const pooled = learning.cells.filter((cell) => cell.resource === resource && cell.model === model && cell.jobType === jobType);
  if (pooled.length === 0) return publish(blankCell(resource, model, jobType, repo));
  const sum = blankCell(resource, model, jobType, repo);
  for (const cell of pooled) {
    sum.attempts += cell.attempts;
    sum.censored += cell.censored;
    sum.reverted += cell.reverted;
    sum.merges += cell.merges;
    sum.goodMerges += cell.goodMerges;
    sum.breakages += cell.breakages;
    sum.dirty += cell.dirty;
    sum.fixups += cell.fixups;
    sum.emptyFailures += cell.emptyFailures;
    sum.launchDeaths += cell.launchDeaths;
    sum.publishDeaths += cell.publishDeaths;
    sum.poolCaps += cell.poolCaps;
    sum.emptyNoops += cell.emptyNoops;
    sum.reviewRejects += cell.reviewRejects;
    sum.wallDeaths += cell.wallDeaths;
    sum.ciFirstPassKnown += cell.ciFirstPassKnown;
    sum.ciFirstPasses += cell.ciFirstPasses;
    for (const { cause, count } of cell.wallCauses ?? []) {
      sum.wallCauseCounts.set(cause, (sum.wallCauseCounts.get(cause) ?? 0) + count);
    }
    if (cell.failureReasons !== null) {
      for (const entry of cell.failureReasons) {
        sum.failureReasonCounts.set(entry.reason, (sum.failureReasonCounts.get(entry.reason) ?? 0) + entry.count);
      }
    }
    if (cell.reviewRejectReasons !== null) {
      for (const entry of cell.reviewRejectReasons) {
        sum.reviewRejectReasonCounts.set(entry.reason, (sum.reviewRejectReasonCounts.get(entry.reason) ?? 0) + entry.count);
      }
    }
    sum.usage += cell.usage;
    sum.usageAllowance += cell.usageAllowance;
    sum.usageAllowanceKnown += cell.usageAllowanceKnown;
    if (cell.meanMinutesToMerge !== null) {
      sum.mergeMinutes += cell.meanMinutesToMerge * cell.merges;
      sum.timedMerges += cell.merges;
    }
  }
  return publish(sum);
}

function meanSuccess(cell: Pick<OutcomeCellView, 'attempts' | 'goodMerges'>): number {
  return (1 + cell.goodMerges) / (2 + cell.attempts);
}

function meanCheapness(cell: Pick<OutcomeCellView, 'attempts' | 'usage'>): number {
  return (1 + cell.attempts) / (1 + cell.usage);
}

function minutesUntil(resetAt: string | null, nowMs: number): number | null {
  if (resetAt === null) return null;
  const ms = Date.parse(resetAt) - nowMs;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms / 60_000;
}

type Block = 'ok' | 'exhausted' | 'reset';

function blockReason(offer: ResourceOffer, cell: OutcomeCellView, nowMs: number): Block {
  if (offer.exhausted === true || offer.slots <= 0 || offer.usageLeftPercent === 0) return 'exhausted';
  const left = minutesUntil(offer.resetAt, nowMs);
  if (left !== null && cell.meanMinutesToMerge !== null && cell.meanMinutesToMerge > left) return 'reset';
  return 'ok';
}

function burnBonus(offer: ResourceOffer, cell: OutcomeCellView, nowMs: number, block: Block): number {
  if (block !== 'ok') return 0;
  const left = minutesUntil(offer.resetAt, nowMs);
  const duration = cell.meanMinutesToMerge;
  if (left === null || duration === null || duration <= 0) return 0;
  return 1 / (1 + left / duration);
}

function meanReward(cell: OutcomeCellView, burn: number): number {
  return meanSuccess(cell) * meanCheapness(cell) * (1 + burn);
}

function sampledReward(cell: OutcomeCellView, burn: number, rng: BanditRng): number {
  const success = betaSample(1 + cell.goodMerges, 1 + Math.max(0, cell.attempts - cell.goodMerges), rng);
  const cheap = gammaSample(1 + cell.attempts, 1 + cell.usage, rng);
  return success * cheap * (1 + burn);
}

interface ScoredOffer {
  offer: ResourceOffer;
  cell: OutcomeCellView;
  block: Block;
  burn: number;
  mean: number;
  sampled: number;
}

function validOffer(offer: ResourceOffer): boolean {
  return offer.resource !== 'codex-cmp' && ident(offer.resource) && ident(offer.model)
    && Number.isInteger(offer.slots) && offer.slots >= 0 && offer.slots <= 10_000
    && (offer.usageLeftPercent === null || (typeof offer.usageLeftPercent === 'number'
      && Number.isFinite(offer.usageLeftPercent) && offer.usageLeftPercent >= 0 && offer.usageLeftPercent <= 100))
    && (offer.resetAt === null || Number.isFinite(Date.parse(offer.resetAt)))
    && (offer.exhausted === undefined || typeof offer.exhausted === 'boolean');
}

function scoreOffers(learning: OutcomeLearning, job: LearnedJob, offers: readonly ResourceOffer[], nowMs: number, explore: boolean): ScoredOffer[] {
  const unique = new Map<string, ResourceOffer>();
  for (const offer of offers) {
    if (!validOffer(offer)) continue;
    const key = `${offer.resource}\0${offer.model}`;
    if (!unique.has(key)) unique.set(key, offer);
  }
  const ordered = [...unique.values()].sort((a, b) => a.resource.localeCompare(b.resource) || a.model.localeCompare(b.model));
  const rng = createSeededRng(`${job.id}:${job.repo}:${job.jobType}`);
  return ordered.map((offer) => {
    const cell = evidenceFor(learning, offer.resource, offer.model, job.jobType, job.repo);
    const block = blockReason(offer, cell, nowMs);
    const burn = burnBonus(offer, cell, nowMs, block);
    const mean = meanReward(cell, burn);
    const sampled = explore && block === 'ok' ? sampledReward(cell, burn, rng) : mean;
    return { offer, cell, block, burn, mean, sampled };
  });
}

function better(rows: readonly ScoredOffer[], field: 'mean' | 'sampled'): ScoredOffer | null {
  let best: ScoredOffer | null = null;
  for (const row of rows) {
    if (best === null || row[field] > best[field]) best = row;
  }
  return best;
}

function formatMinutes(minutes: number): string {
  const rounded = Math.max(1, Math.round(minutes));
  if (rounded < 90) return `${rounded} min`;
  const hours = Math.max(1, Math.round(rounded / 60));
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

function offerLabel(offer: ResourceOffer, offers: readonly ResourceOffer[], withModel: boolean): string {
  const name = resourceWords(offer.resource);
  const shared = offers.filter((other) => resourceWords(other.resource) === name).length > 1;
  if (withModel || shared) return `${name} (${modelWords(offer.model)})`;
  return name;
}

function resetPhrase(offer: ResourceOffer, nowMs: number): string | null {
  const left = minutesUntil(offer.resetAt, nowMs);
  if (left === null || offer.usageLeftPercent === null) return null;
  return `resets in ${formatMinutes(left)} with ${Math.round(offer.usageLeftPercent)}% left`;
}

function formatUsage(usage: number): string {
  return String(Math.round(usage * 100) / 100);
}

function learnedSentence(winner: ScoredOffer, runner: ScoredOffer | null, job: LearnedJob, rows: readonly ScoredOffer[]): string {
  const offers = rows.map((row) => row.offer);
  const who = offerLabel(winner.offer, offers, true);
  if (winner.cell.attempts < 1) {
    if (rows.every((row) => row.cell.attempts < 1)) {
      return `Sent to ${offerLabel(winner.offer, offers, false)} to see whether it ships; no finished ${job.repo} ${job.jobType} jobs are on record yet.`;
    }
    return `Sent to ${offerLabel(winner.offer, offers, false)} to check a resource that has not finished this ${job.repo} ${job.jobType} job yet.`;
  }
  const rate = Math.round(winner.cell.goodMergeRate * 100);
  const usage = formatUsage(winner.cell.meanUsage);
  if (!runner || runner.cell.attempts < 1) {
    return `Sent to ${who} because ${rate}% of its ${job.repo} ${job.jobType} jobs merge without breaking main, at usage ${usage}.`;
  }
  const other = offerLabel(runner.offer, offers, true);
  const cheaper = winner.cell.meanUsage < runner.cell.meanUsage;
  const breakRate = Math.round(runner.cell.breakageRate * 100);
  const cost = cheaper ? ` at lower usage than ${other}` : '';
  const broke = breakRate > 0 ? `${cost ? ',' : ''} and ${other} breaks main on ${breakRate}% of them` : '';
  return `Sent to ${who} because ${rate}% of its ${job.repo} ${job.jobType} jobs merge without breaking main${cost}${broke}.`;
}

function dispatchExplanation(winner: ScoredOffer, feasible: readonly ScoredOffer[], blocked: readonly ScoredOffer[], job: LearnedJob, nowMs: number): string {
  const offers = [...feasible, ...blocked].map((row) => row.offer);
  const skipped = blocked
    .map((row) => ({ row, phrase: resetPhrase(row.offer, nowMs) }))
    .filter((item): item is { row: ScoredOffer; phrase: string } => item.phrase !== null)
    .sort((a, b) => (a.row.offer.usageLeftPercent ?? 100) - (b.row.offer.usageLeftPercent ?? 100));
  const notable = skipped[0];
  if (notable) {
    return `Sent to ${offerLabel(winner.offer, offers, false)} because ${offerLabel(notable.row.offer, offers, false)} ${notable.phrase}.`;
  }
  const runner = better(feasible.filter((row) => row !== winner), 'mean');
  const phrase = resetPhrase(winner.offer, nowMs);
  const bestWithoutBurn = better(feasible.map((row) => ({ ...row, mean: meanReward(row.cell, 0) })), 'mean');
  if (phrase && winner.burn > 0 && bestWithoutBurn !== null
    && (bestWithoutBurn.offer.resource !== winner.offer.resource || bestWithoutBurn.offer.model !== winner.offer.model)) {
    return `Sent to ${offerLabel(winner.offer, offers, false)} because it ${phrase} and still ships this work.`;
  }
  return learnedSentence(winner, runner, job, [...feasible, ...blocked]);
}

/**
 * Choose a resource for one job. Critical work dispatches to whatever can
 * take it now, or nowhere; it does not wait on a reset. Other work may wait
 * only when every offered resource is exhausted or cannot finish before reset.
 */
export function routeLearnedJob(
  learning: OutcomeLearning,
  job: LearnedJob,
  offers: readonly ResourceOffer[],
  options: RouteLearningOptions,
): LearnedRoute {
  if (!ident(job.id) || !ident(job.repo) || !ident(job.jobType) || !Number.isFinite(options.nowMs)) {
    return { action: 'nowhere', resource: null, model: null, explanation: 'This job has no usable id, repo, or type, so it was not routed.', explored: false, score: null };
  }
  const scored = scoreOffers(learning, job, offers, options.nowMs, options.explore !== false);
  const feasible = scored.filter((row) => row.block === 'ok');
  const blocked = scored.filter((row) => row.block !== 'ok');
  const field = options.explore === false ? 'mean' : 'sampled';
  const winner = better(feasible, field);
  if (winner) {
    const meanWinner = better(feasible, 'mean');
    const explored = options.explore !== false && (meanWinner?.offer.resource !== winner.offer.resource || meanWinner?.offer.model !== winner.offer.model);
    return {
      action: 'dispatch',
      resource: winner.offer.resource,
      model: winner.offer.model,
      explanation: dispatchExplanation(winner, feasible, blocked, job, options.nowMs),
      explored,
      score: winner[field],
    };
  }
  if (job.priority === 'critical') {
    return {
      action: 'nowhere',
      resource: null,
      model: null,
      explanation: 'No resource can take this critical job right now, so it is not waiting on a reset.',
      explored: false,
      score: null,
    };
  }
  const waiting = blocked
    .filter((row) => minutesUntil(row.offer.resetAt, options.nowMs) !== null)
    .sort((a, b) => b.mean - a.mean);
  const hold = waiting[0];
  const phrase = hold ? resetPhrase(hold.offer, options.nowMs) : null;
  if (hold && phrase) {
    const offers = scored.map((row) => row.offer);
    return {
      action: 'wait',
      resource: hold.offer.resource,
      model: hold.offer.model,
      explanation: `Waiting until ${offerLabel(hold.offer, offers, false)} ${phrase}, because nothing else can take this job.`,
      explored: false,
      score: null,
    };
  }
  return {
    action: 'nowhere',
    resource: null,
    model: null,
    explanation: 'No offered resource can take this job.',
    explored: false,
    score: null,
  };
}

/** Posterior mean penalties for the seat router. Lower is better. The best resource stays at 0. */
export function learnedSeatPenalty(learning: OutcomeLearning, jobType: string, repo: string): Record<string, number> {
  const scores = new Map<string, number>();
  for (const cell of learning.cells) {
    if (cell.jobType !== jobType || cell.repo !== repo || cell.attempts < 1) continue;
    const score = meanReward(cell, 0);
    const previous = scores.get(cell.resource);
    if (previous === undefined || score > previous) scores.set(cell.resource, score);
  }
  return normalizedPenalties(scores);
}

/**
 * The same posterior means pooled across every recorded cell: a seat-router
 * request carries no fleet job type or repo, so the honest prior is the
 * resource's whole dispatch record across models, job types and repos.
 * Compare allowance cheapness only when every resource has a measured
 * allowance sample. Token totals and imputed charges never enter that
 * comparison. Lower is better, with the best resource at 0.
 */
export function learnedFleetSeatPenalty(learning: OutcomeLearning): Record<string, number> {
  const pooled = new Map<string, Pick<OutcomeCellView, 'attempts' | 'goodMerges' | 'usageAllowance' | 'usageAllowanceKnown'>>();
  for (const cell of learning.cells) {
    if (cell.attempts < 1) continue;
    const acc = pooled.get(cell.resource) ?? { attempts: 0, goodMerges: 0, usageAllowance: 0, usageAllowanceKnown: 0 };
    acc.attempts += cell.attempts;
    acc.goodMerges += cell.goodMerges;
    acc.usageAllowance += cell.usageAllowance;
    acc.usageAllowanceKnown += cell.usageAllowanceKnown;
    pooled.set(cell.resource, acc);
  }
  const scores = new Map<string, number>();
  const comparableAllowance = Array.from(pooled.values()).every((cell) => cell.usageAllowanceKnown > 0);
  for (const [resource, cell] of pooled) {
    const score = meanSuccess(cell);
    scores.set(resource, comparableAllowance
      ? score * meanCheapness({ attempts: cell.usageAllowanceKnown, usage: cell.usageAllowance })
      : score);
  }
  return normalizedPenalties(scores);
}

/**
 * Minimum recorded attempts a resource needs on one repo before its
 * repo-scoped pooled score is trusted over the fleet-wide prior — the same
 * "a few measured attempts" bar the improvement-pattern view uses before it
 * calls a cell recurring.
 */
export const REPO_SEAT_MIN_ATTEMPTS = 3;

/**
 * The pooled seat penalty restricted to one repo's cells. The fleet
 * dispatch router knows which repo an item targets, so it can rank seats
 * by that repo's own record instead of only the whole-fleet prior — a seat
 * that keeps breaking builds on one repo stops looking fleet-average.
 *
 * Cells key repos by the bare ledger name (`phantom`, `locus`); callers
 * pass whatever identity form they hold and both sides normalize to the
 * last path segment, lowercased. That is the same granularity the ledger
 * itself can distinguish: a nameWithOwner and its bare form join, while
 * two same-named repos under different owners share the one record the
 * ledger actually kept.
 *
 * A resource earns a repo-scoped score only when its repo cells carry at
 * least REPO_SEAT_MIN_ATTEMPTS recorded attempts; thinner resources keep
 * the pooled prior rather than a one-job verdict. Returns {} when no
 * resource clears the floor, so the caller falls back to the pooled map.
 */
export function learnedRepoSeatPenalty(learning: OutcomeLearning, repo: string): Record<string, number> {
  const want = repoKey(repo);
  if (want === '') return {};
  const cells: OutcomeCellView[] = [];
  const attempts = new Map<string, number>();
  for (const cell of learning.cells) {
    if (cell.attempts < 1 || repoKey(cell.repo) !== want) continue;
    cells.push(cell);
    attempts.set(cell.resource, (attempts.get(cell.resource) ?? 0) + cell.attempts);
  }
  const covered = new Set<string>();
  for (const [resource, n] of attempts) {
    if (n >= REPO_SEAT_MIN_ATTEMPTS) covered.add(resource);
  }
  if (covered.size === 0) return {};
  return learnedFleetSeatPenalty({ ...learning, cells: cells.filter((c) => covered.has(c.resource)) });
}

function repoKey(repo: string): string {
  const trimmed = repo.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  return slash < 0 ? trimmed : trimmed.slice(slash + 1);
}

function normalizedPenalties(scores: ReadonlyMap<string, number>): Record<string, number> {
  let best = 0;
  for (const score of scores.values()) if (score > best) best = score;
  const penalty: Record<string, number> = {};
  if (!(best > 0)) return penalty;
  for (const [resource, score] of scores) penalty[resource] = Math.min(10, Math.max(0, (best - score) / best));
  return penalty;
}

/** Route the same probe after every finished outcome, using only earlier evidence. */
export function replayLearnedRoutes(
  text: string,
  job: LearnedJob,
  offers: readonly ResourceOffer[],
  options: RouteLearningOptions,
): LearnedRoute[] {
  const parsed = parseEvents(text);
  const routes: LearnedRoute[] = [];
  const partial: ParsedEvent[] = [];
  for (const event of parsed.events) {
    partial.push(event);
    if (event.kind !== 'outcome') continue;
    routes.push(routeLearnedJob(fold(partial, 0), job, offers, options));
  }
  return routes;
}

export function offersFromLearning(learning: OutcomeLearning): ResourceOffer[] {
  const seen = new Set<string>();
  const offers: ResourceOffer[] = [];
  for (const cell of learning.cells) {
    if (cell.resource === 'codex-cmp') continue;
    const key = `${cell.resource}\0${cell.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    offers.push({ resource: cell.resource, model: cell.model, usageLeftPercent: null, resetAt: null, slots: 1 });
  }
  return offers;
}

function cellSentence(cell: OutcomeCellView): string {
  const time = cell.meanMinutesToMerge === null ? 'time to merge unknown' : `${Math.round(cell.meanMinutesToMerge)} min to merge`;
  const tail = [
    ...(cell.reverted > 0 ? [`${cell.reverted} reverted`] : []),
    ...(cell.censored > 0 ? [`${cell.censored} unmerged past the horizon`] : []),
    ...(cell.poolCaps > 0 ? [`${cell.poolCaps} pool-cap empty`] : []),
    ...(cell.emptyNoops > 0 ? [`${cell.emptyNoops} recorded no-op`] : []),
    ...(cell.wallDeaths > 0 ? [`${cell.wallDeaths} provider-walled`] : []),
    ...(cell.reviewRejects > 0 ? [`${cell.reviewRejects} review-rejected`] : []),
    ...(cell.ciFirstPassKnown - cell.ciFirstPasses > 0 ? [`${cell.ciFirstPassKnown - cell.ciFirstPasses} CI-red`] : []),
  ];
  return `${resourceWords(cell.resource)} (${modelWords(cell.model)}) on ${cell.repo} ${cell.jobType} jobs: `
    + `${Math.round(cell.mergeRate * 100)}% merge, ${time}, usage ${formatUsage(cell.meanUsage)}, `
    + `${Math.round(cell.breakageRate * 100)}% breakage`
    + (tail.length > 0 ? `, ${tail.join(', ')}.` : '.');
}

/** Plain sentences for the desktop panel and the CLI. */
export function formatOutcomeLearning(view: OutcomeLearningView, route?: LearnedRoute | null): string {
  const lines = [
    ...(route ? [route.explanation] : []),
    `${view.finished} finished jobs${view.malformed > 0 ? `, ${view.malformed} unreadable lines` : ''}.`,
    ...view.cells.map(cellSentence),
  ];
  if (view.improvementJobs.length > 0) {
    lines.push('Improvement jobs:');
    for (const job of view.improvementJobs) {
      lines.push(`- ${job.title} (${job.attempts} jobs, ${Math.round(job.rate * 100)}%).`);
    }
  }
  return lines.join('\n');
}
