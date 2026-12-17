/**
 * eval-report.ts — RQ-SWE3-EVALFLEET-1: read-only fleet post-merge durability
 * report ("fleet IQ").
 *
 * EVALHARNESS-1 (src/core/eval/router-eval.ts) scores single routing
 * decisions against frozen job lines. This module extends the same honesty
 * stance to fleet outcomes: every merged PR is scored for what happened
 * after the merge — reverts, regressions and follow-up fixes — then rolled
 * up by lane, tier, lane+tier, repo, model, work_class, batch area and
 * author so the weekly report can say which parts of the fleet produce
 * durable work.
 *
 * Inputs (all read-only):
 *   - the metrics jobs ledger (`~/.ashlr-runs/metrics/jobs.jsonl`):
 *     dispatchd's enqueue/claim/batch_claim/launch/finish/publish/outcome
 *     rows. Outcome
 *     rows keyed by PR URL carry `state` MERGED|CLOSED|OPEN, `mergedAt` and
 *     `ttm_s`; publish rows bind a job to its PR URLs. The ledger is
 *     append-only, so readers take its newest bounded tail; a cut window is
 *     reported via `sources.jobs.truncated`, never implied complete.
 *   - optional gh-shaped merged-PR exports (`gh pr list --state merged
 *     --json ...` / `gh search prs --json ...`, a JSON array or JSONL):
 *     mergeCommit sha (the join key to the observation ledger),
 *     statusCheckRollup conclusions, file lists, titles and the recorded
 *     PR author login for revert and overlapping-fix evidence and the
 *     by-author durability rollup.
 *   - the signed post-merge observation ledger rows (already resolved by the
 *     caller): adverse outcomes keyed by mergeCommit.
 *   - the work-market decision journal (`<runs>/metrics/work-market.jsonl`,
 *     optional marketText input): route_decision rows folded per job into
 *     the market-recorded work_class behind the byWorkClass rollup. The
 *     fold is router/market-work-class.ts — a leaf this report can import
 *     without the router outcomes closure.
 *   - an optional caller-supplied community-seat read of the outside-PR
 *     outcome journal (<runs>/metrics/outside-pr-outcomes.jsonl, folded by
 *     router/community-seats.ts): merged non-fleet PRs per attributed agent.
 *     Advisory context only — outside PRs carry no lane/work_class, so they
 *     never enter the merged cohort, the group rollups or the rankings.
 *   - the standing revert set and the red-master breakage journal
 *     (caller-resolved `owner/repo#n` key sets, the same inputs
 *     learnFleetOutcomes and the skill-nudge fold join): recorded reverts
 *     and default-branch culprits mark merges 'reverted'/'regressed'
 *     even when no gh export covers the repo — the evidence channels
 *     every sibling outcome consumer already folds.
 *
 * Honesty rules (same stance as one-ask-reward and job-latency):
 *   - 'stable' requires the 72h observation window elapsed AND an evidence
 *     channel that covers the merge's repo; uncovered merges are
 *     'unobserved', counted and never credited or guessed;
 *   - 'pending' covers merges still inside the window with no adverse row;
 *   - durability rates resolve over resolved merges (stable + adverse) only;
 *   - group rankings sort on the Wilson lower bound, so a 1/1 lane cannot
 *     outrank a 40/41 lane;
 *   - the CI block reports raw adverse rates and a direction, never a
 *     significance claim;
 *   - nothing here merges, routes, requeues or releases credit.
 */

import { wilsonInterval } from '../eval/router-eval.js';
import { ONE_ASK_REWARD_WINDOW_MS } from './one-ask-reward.js';
import { foldRouteDecisionWorkClasses } from '../router/market-work-class.js';
import { prAreaLabel } from '../metrics/telemetry.js';
// Type-only: the caller supplies the already-folded read, so this leaf pulls
// in no router/outcomes runtime closure for every eval-report importer.
import type {
  CommunityAreaTally,
  CommunitySeatOutcome,
  CommunitySeatsCoverage,
  CommunitySeatsState,
  OutsidePrCommunitySeatsRead,
} from '../router/community-seats.js';

export const FLEET_EVAL_REPORT_SCHEMA = 'fleet.eval-report.v1' as const;
/** Adverse post-merge observation window; shared with the one-ask reward. */
export const FLEET_EVAL_OBSERVATION_WINDOW_MS = ONE_ASK_REWARD_WINDOW_MS;
export const DEFAULT_EVAL_DAYS = 7;
export const MAX_EVAL_DAYS = 90;
const MAX_ROWS = 250_000;
const MAX_FAILED_CHECK_NAMES = 20;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Caller-resolved adverse observation rows (already signature-checked). */
export interface EvalObservationRow {
  outcome: 'reverted' | 'regressed' | 'followed-up';
  mergeCommit: string;
  confidence?: 'deterministic' | 'heuristic';
}

/** What a jobsText input may carry: raw ledger text, or the newest bounded
 * tail plus its cut flag (`truncated` true exactly when older bytes were not
 * read). A bare string is a complete, untruncated read. */
export interface EvalReportJobsRead { text: string; truncated: boolean }

/**
 * Standing revert join input — see FleetEvalReportInput.revertJoin.
 * `keys` uses the `owner/repo#n` prKey spelling (lowercase repo), the
 * same key family the outcome learners and community-seat folds join.
 */
export interface EvalRevertJoin {
  keys: ReadonlySet<string>;
  /** improve/revert-outcomes.jsonl read health — the scan journal's own state. */
  ledgerState: 'read' | 'missing' | 'unreadable' | 'too-large';
}

/**
 * Red-master breakage join input — see FleetEvalReportInput.breakageJoin.
 * `keys` uses the `owner/repo#n` prKey spelling; the journal's dual hub
 * labels mean one culprit PR contributes keys under both spellings.
 */
export interface EvalBreakageJoin {
  keys: ReadonlySet<string>;
  /** Bounded-tail read health of metrics/red-master.jsonl. */
  state: 'read' | 'missing' | 'unreadable' | 'not-file';
  truncated: boolean;
}

export interface FleetEvalReportInput {
  /** metrics/jobs.jsonl contents — full text or the newest bounded tail; null when the ledger is absent/unreadable. */
  jobsText: string | EvalReportJobsRead | null;
  /** gh-shaped merged-PR exports; each entry is a JSON array or JSONL text. */
  prsTexts?: readonly string[];
  /** Observation ledger rows and source health, or null to skip the channel. */
  observations?: { sourceState: 'healthy' | 'missing' | 'degraded'; rows: readonly EvalObservationRow[] } | null;
  /**
   * Outside-PR community-seat read — the readOutsidePrCommunitySeats result
   * for the outside-PR outcome journal, windowed on the same look-back.
   * Advisory context: outside PRs carry no lane/work_class and never enter
   * the cohort or group rollups. Null/undefined reports 'unreported'.
   */
  communitySeats?: OutsidePrCommunitySeatsRead | null;
  /**
   * metrics/work-market.jsonl contents — full text or the newest bounded
   * tail; null when the ledger is absent/unreadable, undefined when the
   * caller did not attempt the read ('unreported'). The fold's
   * route_decision rows supply each job's market-recorded work_class for
   * the byWorkClass rollup, per-PR workClass and activity attribution;
   * receipts stamped after untilMs cannot supply evidence.
   */
  marketText?: string | EvalReportJobsRead | null;
  /**
   * Standing revert join — the resolved `owner/repo#n` key set every
   * sibling outcome consumer folds (standingRevertedPrKeys(): the
   * improve outcome ledger, cloud-task revertedBy, the
   * improve/revert-outcomes.jsonl scan journal, post-merge observations
   * and the authority ledger's verified revert:landed rows) plus
   * `ledgerState`, the scan journal's own read health — the coverage
   * signal for git-history reverts of fleet and community merges. The
   * sibling sources fold inside `keys` without separate states, the
   * same fail-closed union `phm fleet outcomes` applies. A membership
   * hit marks the merge 'reverted' with basis 'revert-ledger'
   * (deterministic), including merges the gh export never covered.
   * Null/undefined reports 'unreported' and joins nothing.
   */
  revertJoin?: EvalRevertJoin | null;
  /**
   * Red-master breakage join — resolved `owner/repo#n` culprit keys
   * from the metrics/red-master.jsonl bounded tail (redMasterBreakageKeys;
   * the journal names no repo, so each culprit resolves under both hub
   * repository labels) plus the tail's read state. A membership hit
   * marks the merge 'regressed' with basis 'red-master' (deterministic)
   * — recorded evidence the merge observably broke the default branch,
   * stronger than the gh follow-up heuristic. Null/undefined reports
   * 'unreported' and joins nothing.
   */
  breakageJoin?: EvalBreakageJoin | null;
  /** Report timestamp. */
  nowMs: number;
  /** Look-back length for the merged cohort and activity counters. */
  windowDays?: number;
  /** Window end; defaults to nowMs. */
  untilMs?: number;
}

// ---------------------------------------------------------------------------
// Report shape
// ---------------------------------------------------------------------------

export type MergeDurability = 'reverted' | 'regressed' | 'followed-up' | 'stable' | 'pending' | 'unobserved';
export type CheckState = 'clean' | 'failed-checks' | 'unknown';

export interface EvalPullRequest {
  url: string;
  repo: string;
  number: number;
  jobId: string | null;
  lane: string | null;
  tier: string | null;
  jobRepo: string | null;
  model: string | null;
  /**
   * The producing job's market-recorded work_class — the newest
   * work-market route_decision receipt at or before the window end.
   * Null when the job has no usable decision row or the market ledger
   * was not read; never guessed from the job's other fields.
   */
  workClass: string | null;
  /**
   * The producing job's standing recorded batch source-area label — the
   * `area` field dispatchd's batch_claim rows stamp, propagated onto the
   * shared batch-session fold that member publish/outcome rows key on.
   * Null when the standing claim recorded no usable label (solo work,
   * pre-label batches) or the merge has no producing job — unknown,
   * never guessed.
   */
  area: string | null;
  /**
   * The PR's recorded GitHub author login from the gh export — the
   * agent/contributor identity (`<app>[bot]` for bot accounts, a user
   * login otherwise). Fleet-attributed merges carry the producing
   * app's login here too, so `byAuthor` compares fleet and community
   * producers on the same durability evidence. Null when the export
   * recorded no usable author — unknown, never guessed from the job
   * id, branch name or commit text.
   */
  authorLogin: string | null;
  mergedAt: string | null;
  /** Ledger ttm_s, or mergedAt minus the job's first dispatch timestamp. */
  ttm_s: number | null;
  ttmSource: 'ledger' | 'derived' | null;
  durability: MergeDurability;
  /** observation-ledger | revert-ledger | red-master | gh-revert | gh-follow-up | window | none. */
  durabilityBasis: 'observation-ledger' | 'revert-ledger' | 'red-master' | 'gh-revert' | 'gh-follow-up' | 'window' | 'none';
  durabilityConfidence: 'deterministic' | 'heuristic' | null;
  checks: number | null;
  failedChecks: number | null;
  checkState: CheckState;
  /** The producing job's finish row reported a nonzero exit or pool error. */
  jobFinishFailed: boolean | null;
}

export interface EvalGroupRow {
  name: string;
  launched: number;
  finished: number;
  failedFinishes: number;
  emptyFinishes: number;
  published: number;
  merged: number;
  closed: number;
  stable: number;
  reverted: number;
  regressed: number;
  followedUp: number;
  pending: number;
  unobserved: number;
  durability: { resolved: number; rate: number | null; ci95: [number, number] | null };
  revertRate: number | null;
  followUpRate: number | null;
  ttm: { measured: number; median_s: number | null; p90_s: number | null };
  lead: { measured: number; median_s: number | null; p90_s: number | null };
  checks: { clean: number; failedChecks: number; adverseWithClean: number; adverseWithFailedChecks: number };
}

interface EvalCiBucket {
  merged: number;
  resolved: number;
  adverse: number;
  adverseRate: number | null;
}

export interface FleetEvalReport {
  schema: typeof FLEET_EVAL_REPORT_SCHEMA;
  generatedAt: string;
  window: { days: number; since: string; until: string };
  sources: {
    jobs: { state: 'healthy' | 'missing' | 'degraded'; truncated: boolean; rows: number; events: number; ignored: number };
    pullRequests: { state: 'absent' | 'healthy' | 'degraded'; files: number; rows: number; mergedRows: number; ignored: number };
    observations: { state: 'disabled' | 'healthy' | 'missing' | 'degraded'; rows: number };
    /**
     * Health of the outside-PR outcome journal behind `communitySeats`
     * (<runs>/metrics/outside-pr-outcomes.jsonl). 'unreported' means the
     * caller supplied no read — distinct from 'missing' (no journal yet)
     * and the degraded states. `truncated` marks a cut tail; `ignored`
     * counts rejected journal lines (null unless state==='read').
     */
    communitySeats: { state: CommunitySeatsState | 'unreported'; truncated: boolean; ignored: number | null };
    /**
     * Health of the work-market decision journal behind `byWorkClass`
     * (<runs>/metrics/work-market.jsonl). 'unreported' means the caller
     * supplied no marketText — distinct from 'missing' (ledger absent or
     * unreadable) and 'healthy' (text folded; the fold's tolerant contract
     * skips malformed lines). `truncated` marks a bounded tail;
     * `classifiedJobs` counts jobs whose newest in-bound receipt recorded
     * a route-identifier work_class.
     */
    market: { state: 'unreported' | 'missing' | 'healthy'; truncated: boolean; classifiedJobs: number };
    /**
     * Health of the standing revert join behind the 'revert-ledger'
     * durability basis. `state` is the improve/revert-outcomes.jsonl
     * scan journal's own read health — the coverage signal for
     * git-history reverts of fleet and community merges; the outcome
     * ledger, cloud tasks, post-merge observations and authority index
     * fold inside the caller's key set without separate states, the
     * same fail-closed union `phm fleet outcomes` joins.
     * 'unreported' means the caller supplied no read.
     */
    revertLedger: { state: 'unreported' | 'read' | 'missing' | 'unreadable' | 'too-large' };
    /**
     * Health of the red-master breakage join behind the 'red-master'
     * durability basis (the metrics/red-master.jsonl bounded tail).
     * 'unreported' means the caller supplied no read; `truncated`
     * marks a cut tail.
     */
    redMaster: { state: 'unreported' | 'read' | 'missing' | 'unreadable' | 'not-file'; truncated: boolean };
  };
  jobs: {
    launched: number;
    finished: number;
    failedFinishes: number;
    emptyFinishes: number;
    published: number;
    merged: number;
    closed: number;
  };
  merges: {
    total: number;
    attributed: number;
    unattributed: number;
    stable: number;
    reverted: number;
    regressed: number;
    followedUp: number;
    pending: number;
    unobserved: number;
    resolved: number;
    /** stable/(stable+adverse) * 100 over resolved merges; null when none. */
    fleetIQ: number | null;
    fleetIqCi95: [number, number] | null;
  };
  timeToMerge: { measured: number; median_s: number | null; p90_s: number | null; max_s: number | null };
  mergeLead: { measured: number; median_s: number | null; p90_s: number | null; max_s: number | null };
  ci: {
    measured: number;
    unknown: number;
    clean: EvalCiBucket;
    failedChecks: EvalCiBucket;
    jobFinishFailed: EvalCiBucket;
    direction: 'failed-checks-more-adverse' | 'clean-more-adverse' | 'even' | 'insufficient-data';
  };
  byLane: EvalGroupRow[];
  byTier: EvalGroupRow[];
  byLaneTier: EvalGroupRow[];
  byRepo: EvalGroupRow[];
  /**
   * Same rollup keyed by the producing job's recorded model — the launch
   * or routing row's `model` field joined exactly like lane/tier. Jobs
   * whose routing rows never recorded a model land under 'unattributed';
   * merges with no producing job never enter this dimension.
   */
  byModel: EvalGroupRow[];
  /**
   * Same rollup keyed by the producing job's market-recorded work_class —
   * the task-type axis the work market decided and the router weight fold
   * groups (work_class, lane) proposals on. Jobs whose market decisions
   * never recorded a usable class land under 'unattributed'; merges with
   * no producing job never enter this dimension, matching lane/tier/model.
   * Activity counters attribute through the same per-job class map, so a
   * class's launched/finished/published flow reads beside its merge
   * durability. Requires the marketText input; 'unreported' otherwise.
   */
  byWorkClass: EvalGroupRow[];
  /**
   * Same rollup keyed by the producing job's standing recorded batch
   * source-area label — the `area` field dispatchd's batch_claim rows
   * stamp, validated by the shared prAreaLabel alphabet and resolved
   * newest-claim-wins (a later solo claim clears it). The batch's shared
   * session id carries the label for member publishes and outcomes,
   * which key on the session rather than the member job. Jobs whose
   * standing claim recorded no usable area — solo work and batches from
   * before the label existed — land under 'unattributed'; merges with no
   * producing job never enter this dimension, matching lane/tier/model.
   */
  byArea: EvalGroupRow[];
  /**
   * Merged-cohort durability grouped by the PR's recorded GitHub author
   * login (lowercased — GitHub logins are case-insensitive). Every merged
   * PR lands in exactly one group: fleet-attributed and community merges
   * alike, with merges whose export recorded no usable author under
   * 'unknown'. Like byRepo this dimension covers the whole cohort —
   * the jobs ledger records no author, so launch/finish/publish activity
   * counters stay zero and only the merged-cohort fields populate.
   */
  byAuthor: EvalGroupRow[];
  /** Groups with resolved merges, ranked by Wilson lower bound (most durable first). */
  ranked: { kind: 'lane' | 'tier' | 'lane+tier' | 'repo' | 'model' | 'work-class' | 'area' | 'author'; name: string; resolved: number; durabilityRate: number; lowerBound: number }[];
  pullRequests: EvalPullRequest[];
  /**
   * Community-seat outcome tallies from the outside-PR outcome journal —
   * non-fleet PRs per attributed agent inside the report window, with
   * merged kept/reverted/unknown verdicts, closed-without-merge counts
   * (superseded close→reopen→merge closures excluded) and honest
   * ttm/ttc/review/CI/diff denominators ('unknown' never counts as kept
   * or reverted). Null unless the community-seats read state is 'read';
   * `seats: []` then means no outside merges or closures were journaled
   * inside the window, a real measurement.
   */
  communitySeats: {
    windowDays: number;
    since: string;
    seats: CommunitySeatOutcome[];
    /**
     * Per-area tallies over the same in-window submission cohort — the
     * journaled `areas` labels' kept/reverted/unknown merge verdicts and
     * non-superseded closure counts across every seat, with `unknown`/
     * `empty` counting the cohort's submissions whose `areas` was null
     * versus the recorded `[]`. Present whenever the section is — the
     * whole `communitySeats` object is null unless the read state is
     * 'read', so the tally's own counts are always measured here.
     */
    areas: CommunityAreaTally;
    coverage: CommunitySeatsCoverage | null;
  } | null;
}

// ---------------------------------------------------------------------------
// Row helpers (same tolerant conventions as lane-reward / fleet-ttm)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
const asRow = (value: unknown): Row | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
const str = (row: Row, ...names: string[]): string | null => {
  for (const name of names) {
    const value = row[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
};
const num = (row: Row, ...names: string[]): number | null => {
  for (const name of names) {
    const value = row[name];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
};
const ts = (row: Row, ...names: string[]): number | null => {
  for (const name of names) {
    const value = row[name];
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
};

/**
 * jobs.jsonl timestamp dialect: ts|timestamp|at|time|mergedAt|closedAt|
 * recordedAt|updatedAt, with mergedAt/closedAt preferred on terminal rows —
 * the same field set dispatchd `_vc_pick` and metrics/loop accept.
 */
const LEDGER_TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'mergedAt', 'closedAt', 'recordedAt', 'updatedAt'] as const;

/** First parseable ledger stamp for a row in the given phase; MERGED prefers mergedAt, CLOSED closedAt. */
const ledgerTs = (row: Row, phase: string): number | null => {
  const preferred = phase === 'MERGED' ? 'mergedAt' : phase === 'CLOSED' ? 'closedAt' : null;
  const keys = preferred === null ? LEDGER_TS_KEYS : [preferred, ...LEDGER_TS_KEYS.filter(k => k !== preferred)];
  return ts(row, ...keys);
};

const EVENT = (row: Row): string => (str(row, 'event', 'type', 'kind') ?? '').toLowerCase();
const PHASE = (row: Row): string => (str(row, 'state', 'outcome', 'status', 'phase', 'result', 'conclusion') ?? '').toUpperCase();
const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;

/** Canonical join key for a GitHub PR URL; null when the value is not one. */
export function prKeyOf(value: unknown): { key: string; repo: string; number: number } | null {
  if (typeof value !== 'string') return null;
  const m = PR_URL_RE.exec(value.trim());
  if (!m) return null;
  return { key: `https://github.com/${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}/pull/${m[3]}`, repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
}

const prUrlOf = (row: Row): ReturnType<typeof prKeyOf> =>
  prKeyOf(row['url']) ?? prKeyOf(row['prUrl']) ?? prKeyOf(row['pr_url']) ?? prKeyOf(row['pr']) ?? prKeyOf(row['html_url']);

// ---------------------------------------------------------------------------
// jobs.jsonl fold
// ---------------------------------------------------------------------------

export interface RoutingRow { atMs: number; lane: string | null; tier: string | null; repo: string | null; model: string | null }
/**
 * `failed`/`empty` are null when the finish row did not say (no numeric
 * exit code / no boolean `empty` flag): missing evidence is not a clean run.
 */
export interface FinishRow { atMs: number; failed: boolean | null; empty: boolean | null }
export interface JobFold {
  routes: RoutingRow[];
  finishes: FinishRow[];
  /** Finish rows with no usable timestamp: evidence of a finish, but not of when. */
  undatedFinishes: Omit<FinishRow, 'atMs'>[];
  urls: Set<string>;
  /**
   * The job's standing recorded batch source-area label — the `area`
   * field dispatchd's batch_claim rows stamp, validated by the shared
   * prAreaLabel alphabet. Newest claim wins: a later solo `claim` row
   * clears it, matching the router outcome fold. For a batch session id
   * (`RQ-BATCH-*`) the label its members' batch_claim rows recorded is
   * propagated on, since session claim/launch rows carry no `area` of
   * their own while member publish/outcome rows key on the session.
   */
  area: string | null;
}

export interface OutcomeRow {
  state: string;
  atMs: number | null;
  ttmS: number | null;
  jobId: string | null;
  repo: string | null;
  mergeCommit: string | null;
}

/** A windowed activity event attributed to a lane/tier/model/area when the row or its job carries one. */
export interface ActivityEvent {
  kind: 'launch' | 'finish' | 'publish' | 'merged' | 'closed';
  jobId: string | null;
  lane: string | null;
  tier: string | null;
  model: string | null;
  /** The producing job's standing recorded batch area label; null when none. */
  area: string | null;
  failed: boolean | null;
  empty: boolean | null;
}

export interface LedgerFold {
  jobByUrl: Map<string, string>;
  jobs: Map<string, JobFold>;
  /** Outcome rows keyed by canonical PR URL, or `job:<id>` when no URL exists. */
  outcomes: Map<string, OutcomeRow>;
  /** Windowed activity events for group counters. */
  activity: ActivityEvent[];
  counts: { rows: number; events: number; ignored: number };
}

const ROUTING_EVENTS = new Set(['enqueue', 'claim', 'launch', 'queued']);
const FINISH_EVENTS = new Set(['finish', 'finished', 'complete', 'completed']);
const PUBLISH_EVENTS = new Set(['publish', 'published']);
const OUTCOME_EVENTS = new Set(['outcome', 'result', 'resolved', 'resolution']);

export function foldJobsLedger(text: string, sinceMs: number, untilMs: number): LedgerFold {
  const counts = { rows: 0, events: 0, ignored: 0 };
  const parsed: Row[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    counts.rows++;
    if (parsed.length >= MAX_ROWS) { counts.ignored++; continue; }
    try {
      const row = asRow(JSON.parse(trimmed));
      if (!row) throw new Error('not an object');
      parsed.push(row);
    } catch { counts.ignored++; }
  }
  const jobOf = (row: Row): string | null => str(row, 'job', 'job_id', 'jobId', 'id');
  const jobByUrl = new Map<string, string>();
  for (const row of parsed) {
    const job = jobOf(row);
    const pr = prUrlOf(row);
    if (job && pr) jobByUrl.set(pr.key, job);
  }
  const jobs = new Map<string, JobFold>();
  const outcomes = new Map<string, OutcomeRow>();
  const activity: { event: ActivityEvent; atMs: number }[] = [];
  // batch id -> recorded area label, from members' batch_claim rows. The
  // shared session's own claim/launch rows carry no `area`, so this map is
  // how the session fold (the id publish/outcome/activity rows key on)
  // learns the label its batch worked.
  const batchAreas = new Map<string, string>();
  const jobFold = (id: string): JobFold => {
    let fold = jobs.get(id);
    if (!fold) { fold = { routes: [], finishes: [], undatedFinishes: [], urls: new Set(), area: null }; jobs.set(id, fold); }
    return fold;
  };
  const recordActivity = (atMs: number, event: ActivityEvent): void => {
    activity.push({ event, atMs });
  };
  for (const row of parsed) {
    const event = EVENT(row);
    const phase = PHASE(row);
    const atMs = ledgerTs(row, phase);
    const inWindow = atMs !== null && atMs >= sinceMs && atMs < untilMs;
    const job = jobOf(row);
    const pr = prUrlOf(row);
    const outcomeRow = OUTCOME_EVENTS.has(event) || (event === '' && ['MERGED', 'CLOSED', 'OPEN'].includes(phase));
    if (ROUTING_EVENTS.has(event)) {
      counts.events++;
      if (atMs === null) continue;
      const route = {
        atMs,
        lane: str(row, 'lane', 'pool', 'arm'), tier: str(row, 'tier'),
        repo: str(row, 'repo'), model: str(row, 'model'),
      };
      if (job) {
        const jf = jobFold(job);
        jf.routes.push(route);
        // A solo claim supersedes any earlier batch claim: the standing
        // verdict is "no recorded area", same as the router outcome fold.
        if (event === 'claim') jf.area = null;
      }
      if (inWindow && event === 'launch') {
        recordActivity(atMs, { kind: 'launch', jobId: job, lane: route.lane, tier: route.tier, model: route.model, area: null, failed: false, empty: false });
      }
      continue;
    }
    if (event === 'batch_claim') {
      counts.events++;
      // The member's own claim receipt: its `area` label (validated by the
      // shared prAreaLabel alphabet — malformed stays unknown, never a
      // guess) is the job's standing area, and the batch id it names lets
      // the session fold inherit the same label below.
      const area = prAreaLabel(row['area']);
      if (job) jobFold(job).area = area;
      const batch = str(row, 'batch', 'batch_id', 'batchId');
      if (batch !== null && area !== null) batchAreas.set(batch, area);
      continue;
    }
    if (FINISH_EVENTS.has(event)) {
      counts.events++;
      const code = row['exit_code'] ?? row['exitCode'];
      const failed = typeof code === 'number' && Number.isFinite(code) ? code !== 0
        : typeof row['pool_error'] === 'string' && row['pool_error'] !== '' ? true : null;
      const empty = typeof row['empty'] === 'boolean' ? row['empty'] : null;
      if (job) {
        if (atMs !== null) jobFold(job).finishes.push({ atMs, failed, empty });
        else jobFold(job).undatedFinishes.push({ failed, empty });
      }
      if (inWindow) {
        recordActivity(atMs, { kind: 'finish', jobId: job, lane: str(row, 'lane', 'pool', 'arm'), tier: str(row, 'tier'), model: str(row, 'model'), area: null, failed, empty });
      }
      continue;
    }
    if (PUBLISH_EVENTS.has(event) || (!outcomeRow && phase === 'PUBLISHED')) {
      counts.events++;
      if (job && pr) jobFold(job).urls.add(pr.key);
      if (inWindow) {
        recordActivity(atMs, { kind: 'publish', jobId: job, lane: str(row, 'lane', 'pool', 'arm'), tier: str(row, 'tier'), model: str(row, 'model'), area: null, failed: false, empty: false });
      }
      continue;
    }
    if (outcomeRow) {
      counts.events++;
      const url = pr ? pr.key : (job ? `job:${job}` : null);
      if (!url) { counts.ignored++; continue; }
      const mergedAtMs = ts(row, 'mergedAt') ?? atMs;
      const mergeCommitRow = row['mergeCommit'];
      const mergeCommit = str(row, 'mergeCommit', 'merge_commit_sha', 'mergeCommitOid')
        ?? (asRow(mergeCommitRow) ? str(asRow(mergeCommitRow)!, 'oid', 'sha') : null);
      const prev = outcomes.get(url);
      // Latest outcome wins; a repeated terminal row at the same ts is a dup.
      if (!prev || (mergedAtMs ?? -1) >= (prev.atMs ?? -1)) {
        outcomes.set(url, {
          state: phase, atMs: mergedAtMs, ttmS: num(row, 'ttm_s', 'ttmS'),
          jobId: job ?? (pr ? jobByUrl.get(pr.key) ?? null : null),
          repo: pr?.repo ?? str(row, 'repo'), mergeCommit,
        });
      }
      if (inWindow && (phase === 'MERGED' || phase === 'CLOSED')) {
        recordActivity(atMs, { kind: phase === 'MERGED' ? 'merged' : 'closed', jobId: job ?? (pr ? jobByUrl.get(pr.key) ?? null : null), lane: str(row, 'lane', 'pool', 'arm'), tier: str(row, 'tier'), model: str(row, 'model'), area: null, failed: false, empty: false });
      }
      continue;
    }
    // Unrecognized event kinds are valid ledger rows, just not ours.
  }
  // Resolve after reading the ledger so late-arriving routes can still supply
  // attribution, provided their timestamps do not postdate the activity.
  const latestRoutes = new Map<string, RoutingRow[]>();
  for (const { event, atMs } of activity) {
    if (!event.jobId || (event.lane !== null && event.tier !== null && event.model !== null)) continue;
    let routes = latestRoutes.get(event.jobId);
    if (!routes) {
      routes = [...(jobs.get(event.jobId)?.routes ?? [])].sort((a, b) => a.atMs - b.atMs).reverse();
      latestRoutes.set(event.jobId, routes);
    }
    const route = routes.find((row) => row.atMs <= atMs);
    event.lane ??= route?.lane ?? null;
    event.tier ??= route?.tier ?? null;
    event.model ??= route?.model ?? null;
  }
  // Propagate each batch's recorded area label onto its shared session
  // fold, then stamp every activity event with its producing job's
  // standing label — the same newest-claim-wins value the merged cohort
  // reads off fold.jobs.
  for (const [batchId, area] of batchAreas) {
    const session = jobs.get(batchId);
    if (session !== undefined && session.area === null) session.area = area;
  }
  for (const { event } of activity) {
    if (event.jobId !== null) event.area = jobs.get(event.jobId)?.area ?? null;
  }
  return { jobByUrl, jobs, outcomes, activity: activity.map(({ event }) => event), counts };
}

// ---------------------------------------------------------------------------
// gh-shaped PR export parse
// ---------------------------------------------------------------------------

export interface GhPullRequest {
  key: string;
  url: string;
  repo: string;
  number: number;
  title: string | null;
  state: string | null;
  mergedAtMs: number | null;
  mergeCommit: string | null;
  files: string[];
  checks: { total: number; failed: number; pending: number; failedNames: string[] } | null;
  commitSubjects: string[];
  body: string | null;
  /**
   * The PR's recorded GitHub author login — the agent/contributor identity
   * gh's `author` field carries (`{ login }` object or a bare login string on
   * some export shapes; a ghost or absent author stays null). Bot accounts
   * keep their `[bot]` suffix, so `devin-ai-integration[bot]` and
   * `ashlr-fleet[bot]` name the producing agent while a human login names the
   * contributor. Bounded to GitHub's login grammar; anything else is skipped,
   * never recorded raw.
   */
  authorLogin: string | null;
}

const FAILED_CHECK = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PASSED_CHECK = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/**
 * GitHub login grammar, bounded: alphanumerics plus `-`, `_` and `.` inside,
 * a leading alphanumeric, at most 128 characters, with an optional literal
 * `[bot]` suffix for app/bot accounts. gh's `author` is already
 * GitHub-constrained; the bound only refuses shapes that are not a login.
 */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?:\[bot\])?$/;

/**
 * The PR author's recorded login. gh nests author as `{ login }` on
 * `pr list`/`pr view --json author` and some search shapes emit a bare
 * string; a ghost (`null`), missing or off-grammar value stays null —
 * unknown, never a guess.
 */
function parseAuthorLogin(value: unknown): string | null {
  const raw = typeof value === 'string' ? value : asRow(value)?.['login'];
  if (typeof raw !== 'string') return null;
  const login = raw.trim();
  return GITHUB_LOGIN_RE.test(login) ? login : null;
}

type GroupDim = 'lane' | 'tier' | 'laneTier' | 'repo' | 'model' | 'workClass' | 'area' | 'author';

function rankKind(dim: GroupDim): FleetEvalReport['ranked'][number]['kind'] {
  switch (dim) {
    case 'laneTier':
      return 'lane+tier';
    case 'workClass':
      return 'work-class';
    case 'lane':
    case 'tier':
    case 'repo':
    case 'model':
    case 'area':
    case 'author':
      return dim;
    default: {
      const unexpected: never = dim;
      return unexpected;
    }
  }
}

function parseChecks(value: unknown, requiredValue: unknown, head: string | null, mergedAtMs: number | null): GhPullRequest['checks'] {
  // A rollup alone does not identify the required contexts or the commit it
  // describes. Require an explicit, complete list and head-bound observations.
  if (!head || !/^[0-9a-f]{40}$/i.test(head) || !Array.isArray(requiredValue) || requiredValue.length === 0
    || !requiredValue.every((n) => typeof n === 'string' && n.trim() !== '')
    || new Set(requiredValue).size !== requiredValue.length) return null;
  const container = asRow(value);
  const contexts = Array.isArray(value) ? value
    : Array.isArray(container?.['nodes']) ? container['nodes'] as unknown[]
    : Array.isArray(asRow(container?.['contexts'])?.['nodes']) ? asRow(container!['contexts'])!['nodes'] as unknown[]
    : null;
  if (!contexts) return null;
  let failed = 0, pending = 0;
  const failedNames: string[] = [];
  for (const name of requiredValue as string[]) {
    const matches = contexts.map(asRow).filter((c) => c && str(c, 'name', 'context') === name
      && str(c, 'headSha', 'head_sha') === head);
    // Multiple runs may include stale retries; do not guess which was current.
    if (matches.length !== 1) return null;
    const ctx = matches[0]!;
    if (mergedAtMs !== null) {
      const completed = ts(ctx, 'completedAt', 'completed_at');
      if (completed === null || completed > mergedAtMs) return null;
    }
    const conclusion = str(ctx, 'conclusion', 'state')?.toUpperCase() ?? null;
    if (ctx['status'] !== undefined && ctx['status'] !== 'COMPLETED') {
      pending++;
    } else if (conclusion && FAILED_CHECK.has(conclusion)) {
      failed++;
      if (failedNames.length < MAX_FAILED_CHECK_NAMES) failedNames.push(name);
    } else if (!conclusion || !PASSED_CHECK.has(conclusion)) {
      pending++;
    }
  }
  return { total: requiredValue.length, failed, pending, failedNames };
}

function parsePrRow(raw: unknown): GhPullRequest | null {
  const row = asRow(raw);
  if (!row) return null;
  let pr = prUrlOf(row);
  if (!pr) {
    const number = row['number'];
    const repo = asRow(row['repository']) ?? asRow(row['headRepository']);
    const nameWithOwner = repo ? str(repo, 'nameWithOwner', 'name_with_owner') : null;
    if (Number.isSafeInteger(number) && (number as number) > 0 && nameWithOwner && /^[\w.-]+\/[\w.-]+$/.test(nameWithOwner)) {
      pr = prKeyOf(`https://github.com/${nameWithOwner}/pull/${number}`);
    }
  }
  if (!pr) return null;
  const mergeCommitRow = row['mergeCommit'];
  const mergeCommit = typeof mergeCommitRow === 'string' ? mergeCommitRow
    : asRow(mergeCommitRow) ? str(asRow(mergeCommitRow)!, 'oid', 'sha')
    : str(row, 'merge_commit_sha', 'mergeCommitOid');
  const files = (Array.isArray(row['files']) ? row['files'] as unknown[] : []).flatMap((f) => {
    if (typeof f === 'string') return [f];
    const rec = asRow(f);
    const path = rec ? str(rec, 'path', 'filename') : null;
    return path ? [path] : [];
  });
  const commitsContainer = asRow(row['commits']);
  const commitsRaw = Array.isArray(row['commits']) ? row['commits'] as unknown[]
    : Array.isArray(commitsContainer?.['nodes']) ? commitsContainer!['nodes'] as unknown[] : [];
  const commitSubjects: string[] = [];
  for (const c of commitsRaw) {
    const rec = asRow(c);
    const subject = rec ? str(rec, 'messageHeadline', 'message', 'subject') : null;
    if (subject && commitSubjects.length < 50) commitSubjects.push(subject.split('\n')[0]!);
  }
  const state = (str(row, 'state') ?? '').toUpperCase() || null;
  const mergedAtMs = ts(row, 'mergedAt') ?? (state === 'MERGED' ? ts(row, 'closedAt') : null);
  return {
    key: pr.key,
    url: `https://github.com/${pr.repo}/pull/${pr.number}`,
    repo: pr.repo,
    number: pr.number,
    title: str(row, 'title'),
    state,
    mergedAtMs,
    mergeCommit,
    files,
    checks: state === 'MERGED' && mergedAtMs === null ? null : parseChecks(row['statusCheckRollup'] ?? row['statusCheckRollupState'] ?? row['checkSuites'], row['requiredChecks'], str(row, 'headRefOid'), mergedAtMs),
    commitSubjects,
    body: str(row, 'body'),
    authorLogin: parseAuthorLogin(row['author']),
  };
}

export function parseGhPullRequests(text: string): { rows: GhPullRequest[]; ignored: number } {
  const trimmed = text.trim();
  if (trimmed === '') return { rows: [], ignored: 0 };
  const rows: GhPullRequest[] = [];
  let ignored = 0;
  const push = (value: unknown): void => {
    const row = parsePrRow(value);
    if (row) rows.push(row); else ignored++;
  };
  try {
    const value: unknown = JSON.parse(trimmed);
    if (Array.isArray(value)) { for (const entry of value) push(entry); return { rows, ignored }; }
    if (asRow(value)) { push(value); return { rows, ignored }; }
  } catch { /* not a single JSON document — try JSONL */ }
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    try { push(JSON.parse(line)); } catch { ignored++; }
  }
  return { rows, ignored };
}

// ---------------------------------------------------------------------------
// Durability evidence
// ---------------------------------------------------------------------------

const REVERT_TITLE_RE = /^\s*revert\s+["'“](.+)["'”]\s*$/i;
const REVERT_REF_RE = /\brevert(?:s|ed)?(?:\s+of)?\s+#(\d+)\b/i;
const FOLLOWUP_TITLE_RE = /\b(fix|hotfix|revert|follow[\s-]?up)\b/i;

export type AdverseOutcome = 'reverted' | 'regressed' | 'followed-up';
interface AdverseHit { outcome: AdverseOutcome; confidence: 'deterministic' | 'heuristic'; basis: 'observation-ledger' | 'revert-ledger' | 'red-master' | 'gh-revert' | 'gh-follow-up' }

function deterministicRevert(p: { number: number; title: string | null }, later: GhPullRequest): boolean {
  if (later.number === p.number) return false;
  if (p.title) {
    const titleRevert = REVERT_TITLE_RE.exec(later.title ?? '');
    if (titleRevert && titleRevert[1]!.trim() === p.title) return true;
    if (later.commitSubjects.some((s) => {
      const m = /^\s*revert\s+["'“](.+)["'”]/i.exec(s);
      return m !== null && m[1]!.trim() === p.title;
    })) return true;
  }
  const ref = REVERT_REF_RE.exec(`${later.title ?? ''}\n${later.body ?? ''}`);
  return ref !== null && Number(ref[1]) === p.number;
}

function overlappingFix(p: GhPullRequest, later: GhPullRequest): boolean {
  if (later.number === p.number || !FOLLOWUP_TITLE_RE.test(later.title ?? '')) return false;
  if (deterministicRevert(p, later)) return false;
  if (p.files.length === 0 || later.files.length === 0) return false;
  const paths = new Set(p.files);
  return later.files.some((f) => paths.has(f));
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

interface CohortEntry {
  pr: EvalPullRequest;
  lane: string;
  tier: string;
  laneTier: string;
  repo: string;
  model: string;
  workClass: string;
  /** The producing job's standing recorded batch area label, or 'unattributed'. */
  area: string;
  /** Lowercased recorded author login, or 'unknown' when the export carried none. */
  author: string;
}

const percentile = (sorted: readonly number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;

function timeStats(values: readonly number[]): { measured: number; median_s: number | null; p90_s: number | null; max_s: number | null } {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0
    ? { measured: 0, median_s: null, p90_s: null, max_s: null }
    : { measured: sorted.length, median_s: percentile(sorted, 50), p90_s: percentile(sorted, 90), max_s: sorted[sorted.length - 1]! };
}

interface GroupAcc extends EvalGroupRow { _ttm: number[]; _lead: number[] }

function newGroup(name: string): GroupAcc {
  return {
    name, launched: 0, finished: 0, failedFinishes: 0, emptyFinishes: 0, published: 0,
    merged: 0, closed: 0, stable: 0, reverted: 0, regressed: 0, followedUp: 0, pending: 0, unobserved: 0,
    durability: { resolved: 0, rate: null, ci95: null },
    revertRate: null, followUpRate: null,
    ttm: { measured: 0, median_s: null, p90_s: null },
    lead: { measured: 0, median_s: null, p90_s: null },
    checks: { clean: 0, failedChecks: 0, adverseWithClean: 0, adverseWithFailedChecks: 0 },
    _ttm: [], _lead: [],
  };
}

function finishGroup(group: GroupAcc): EvalGroupRow {
  const resolved = group.stable + group.reverted + group.regressed + group.followedUp;
  group.durability = {
    resolved,
    rate: resolved > 0 ? group.stable / resolved : null,
    ci95: wilsonInterval(group.stable, resolved),
  };
  group.revertRate = resolved > 0 ? group.reverted / resolved : null;
  group.followUpRate = resolved > 0 ? (group.regressed + group.followedUp) / resolved : null;
  const t = timeStats(group._ttm);
  group.ttm = { measured: t.measured, median_s: t.median_s, p90_s: t.p90_s };
  const l = timeStats(group._lead);
  group.lead = { measured: l.measured, median_s: l.median_s, p90_s: l.p90_s };
  const { _ttm, _lead, ...row } = group;
  return row;
}

// ---------------------------------------------------------------------------
// Report build
// ---------------------------------------------------------------------------

export function buildFleetEvalReport(input: FleetEvalReportInput): FleetEvalReport {
  const nowMs = input.nowMs;
  const untilMs = input.untilMs ?? nowMs;
  const windowDays = Math.min(MAX_EVAL_DAYS, Math.max(1, Math.floor(input.windowDays ?? DEFAULT_EVAL_DAYS) || DEFAULT_EVAL_DAYS));
  const sinceMs = untilMs - windowDays * 86_400_000;

  const jobsRead = input.jobsText === null ? null
    : typeof input.jobsText === 'string' ? { text: input.jobsText, truncated: false }
    : input.jobsText;
  const fold = jobsRead !== null
    ? foldJobsLedger(jobsRead.text, sinceMs, untilMs)
    : { jobByUrl: new Map<string, string>(), jobs: new Map<string, JobFold>(),
        outcomes: new Map<string, OutcomeRow>(), activity: [] as ActivityEvent[],
        counts: { rows: 0, events: 0, ignored: 0 } };

  // --- work-market work_class join ---------------------------------------------
  // The market journals one route_decision per re-decided job; the fold
  // keeps each job's newest in-bound receipt's class. Receipts stamped
  // after the window end cannot supply evidence for in-window merges.
  const marketState: FleetEvalReport['sources']['market']['state'] =
    input.marketText === undefined ? 'unreported' : input.marketText === null ? 'missing' : 'healthy';
  const marketTruncated = input.marketText !== null && input.marketText !== undefined && typeof input.marketText === 'object'
    ? input.marketText.truncated : false;
  const marketText = input.marketText === undefined || input.marketText === null ? null
    : typeof input.marketText === 'string' ? input.marketText : input.marketText.text;
  const workClassByJob = marketText === null
    ? new Map<string, string>()
    : foldRouteDecisionWorkClasses(marketText, untilMs / 1000);

  // --- gh export --------------------------------------------------------------
  const ghRows: GhPullRequest[] = [];
  let ghIgnored = 0;
  for (const text of input.prsTexts ?? []) {
    const parsed = parseGhPullRequests(text);
    ghRows.push(...parsed.rows);
    ghIgnored += parsed.ignored;
  }
  const ghByKey = new Map<string, GhPullRequest>();
  for (const row of ghRows) {
    const prev = ghByKey.get(row.key);
    if (!prev || (row.mergedAtMs ?? -1) > (prev.mergedAtMs ?? -1)) ghByKey.set(row.key, row);
  }
  const ghMerged: GhPullRequest[] = [];
  const ghMergedByRepo = new Map<string, GhPullRequest[]>();
  const ghCoveredRepos = new Set<string>();
  for (const row of ghByKey.values()) {
    ghCoveredRepos.add(row.repo.toLowerCase());
    if (row.state === 'MERGED' || (row.state === null && row.mergedAtMs !== null)) {
      ghMerged.push(row);
      const list = ghMergedByRepo.get(row.repo.toLowerCase()) ?? [];
      list.push(row);
      ghMergedByRepo.set(row.repo.toLowerCase(), list);
    }
  }

  // --- observation ledger -------------------------------------------------------
  const obsByCommit = new Map<string, { outcome: AdverseOutcome; confidence: 'deterministic' | 'heuristic' }>();
  const obsRank = (outcome: AdverseOutcome): number => (outcome === 'reverted' ? 3 : outcome === 'regressed' ? 2 : 1);
  for (const row of input.observations?.rows ?? []) {
    const confidence = row.confidence === 'deterministic' ? 'deterministic' : 'heuristic';
    const prev = obsByCommit.get(row.mergeCommit);
    if (!prev || obsRank(row.outcome) > obsRank(prev.outcome) ||
        (obsRank(row.outcome) === obsRank(prev.outcome) && confidence === 'deterministic' && prev.confidence === 'heuristic')) {
      obsByCommit.set(row.mergeCommit, { outcome: row.outcome, confidence });
    }
  }

  // --- merged cohort ------------------------------------------------------------
  interface MergedPr {
    key: string; url: string; repo: string; number: number;
    mergedAtMs: number | null; ttmLedger: number | null;
    jobId: string | null;
    gh: GhPullRequest | null; mergeCommit: string | null;
    outcomeRepo: string | null;
  }
  const cohort = new Map<string, MergedPr>();
  for (const [url, outcome] of fold.outcomes) {
    if (outcome.state !== 'MERGED' || outcome.atMs === null || outcome.atMs < sinceMs || outcome.atMs >= untilMs) continue;
    const pr = prKeyOf(url);
    const key = pr?.key ?? url;
    const gh = ghByKey.get(key) ?? null;
    cohort.set(key, {
      key, url: gh?.url ?? (pr ? `https://github.com/${pr.repo}/pull/${pr.number}` : url),
      repo: gh?.repo ?? pr?.repo ?? outcome.repo ?? 'unknown',
      number: pr?.number ?? gh?.number ?? 0,
      mergedAtMs: outcome.atMs, ttmLedger: outcome.ttmS,
      jobId: outcome.jobId ?? (pr ? fold.jobByUrl.get(pr.key) ?? null : fold.jobByUrl.get(url) ?? null),
      gh, mergeCommit: outcome.mergeCommit ?? gh?.mergeCommit ?? null,
      outcomeRepo: outcome.repo,
    });
  }
  for (const row of ghMerged) {
    if (row.mergedAtMs === null || row.mergedAtMs < sinceMs || row.mergedAtMs >= untilMs || cohort.has(row.key)) continue;
    cohort.set(row.key, {
      key: row.key, url: row.url, repo: row.repo, number: row.number,
      mergedAtMs: row.mergedAtMs, ttmLedger: null,
      jobId: fold.jobByUrl.get(row.key) ?? null,
      gh: row, mergeCommit: row.mergeCommit, outcomeRepo: null,
    });
  }

  const laterByRepo = (repo: string, mergedAtMs: number, number: number): GhPullRequest[] =>
    (ghMergedByRepo.get(repo.toLowerCase()) ?? []).filter((r) =>
      r.mergedAtMs !== null && (r.mergedAtMs > mergedAtMs || (r.mergedAtMs === mergedAtMs && r.number > number)));

  const entries: CohortEntry[] = [];
  for (const merged of cohort.values()) {
    // Attribution: latest routing row for the job at or before the merge.
    const foldJob = merged.jobId ? fold.jobs.get(merged.jobId) : undefined;
    let route: RoutingRow | null = null;
    if (foldJob && foldJob.routes.length > 0) {
      const sorted = [...foldJob.routes].sort((a, b) => a.atMs - b.atMs);
      route = sorted.reverse().find((r) => merged.mergedAtMs !== null && r.atMs <= merged.mergedAtMs) ?? null;
    }
    const finish = foldJob && foldJob.finishes.length > 0
      ? [...foldJob.finishes].sort((a, b) => a.atMs - b.atMs)
          .reverse().find((f) => merged.mergedAtMs !== null && f.atMs <= merged.mergedAtMs) ?? null
      : null;

    // Durability. The worst evidence across channels wins: a deterministic
    // gh revert still overrides a heuristic ledger follow-up on the same
    // mergeCommit. gh evidence only fires when the export covers the repo.
    let adverse: AdverseHit | null = null;
    const adverseRank = (hit: AdverseHit): number =>
      obsRank(hit.outcome) * 10 + (hit.confidence === 'deterministic' ? 1 : 0);
    const offer = (hit: AdverseHit): AdverseHit =>
      !adverse || adverseRank(hit) > adverseRank(adverse) ? hit : adverse;
    if (merged.mergeCommit) {
      const obs = obsByCommit.get(merged.mergeCommit);
      if (obs) adverse = offer({ outcome: obs.outcome, confidence: obs.confidence, basis: 'observation-ledger' });
    }
    // Standing evidence joins: resolved `owner/repo#n` keys cover merges
    // the gh export never saw (ledger-only cohort rows, uncovered repos)
    // and apply inside or outside the export's repo coverage — the same
    // sets `phm fleet outcomes`, `phm select` and the outcome learners
    // fold. Offered before the gh heuristics so a recorded revert or
    // red-master culprit keeps its basis when the title convention
    // agrees; the observation-ledger offer above still wins ties
    // because mergeCommit-keyed signed evidence outranks PR-keyed sets.
    const standingKey = merged.number > 0 ? `${merged.repo.toLowerCase()}#${merged.number}` : null;
    if (standingKey !== null) {
      if (input.revertJoin?.keys.has(standingKey)) {
        adverse = offer({ outcome: 'reverted', confidence: 'deterministic', basis: 'revert-ledger' });
      }
      if (input.breakageJoin?.keys.has(standingKey)) {
        adverse = offer({ outcome: 'regressed', confidence: 'deterministic', basis: 'red-master' });
      }
    }
    const covered = ghCoveredRepos.has(merged.repo.toLowerCase());
    if (covered && merged.mergedAtMs !== null) {
      const laters = laterByRepo(merged.repo, merged.mergedAtMs, merged.number);
      // A ledger-only merge still earns deterministic revert detection via
      // `Revert #N` references; title-match and follow-up overlap need its row.
      if (laters.some((r) => deterministicRevert({ number: merged.number, title: merged.gh?.title ?? null }, r))) {
        adverse = offer({ outcome: 'reverted', confidence: 'deterministic', basis: 'gh-revert' });
      } else if (merged.gh !== null && laters.some((r) => overlappingFix(merged.gh!, r))) {
        adverse = offer({ outcome: 'followed-up', confidence: 'heuristic', basis: 'gh-follow-up' });
      }
    }
    const windowElapsed = merged.mergedAtMs !== null && nowMs - merged.mergedAtMs >= FLEET_EVAL_OBSERVATION_WINDOW_MS;
    const durability: MergeDurability = adverse ? adverse.outcome
      : !windowElapsed ? 'pending'
      : merged.gh !== null ? 'stable'
      : 'unobserved';

    const checks = merged.gh?.checks ?? null;
    const firstRouteMs = foldJob && foldJob.routes.length > 0
      ? Math.min(...foldJob.routes.map((r) => r.atMs).filter((at) => at > 0))
      : null;
    const derivedLead = merged.mergedAtMs !== null && firstRouteMs !== null && Number.isFinite(firstRouteMs) && merged.mergedAtMs >= firstRouteMs
      ? Math.round((merged.mergedAtMs - firstRouteMs) / 1000)
      : null;
    const ttmLedger = merged.ttmLedger;
    const pr: EvalPullRequest = {
      url: merged.url,
      repo: merged.repo,
      number: merged.number,
      jobId: merged.jobId,
      lane: route?.lane ?? null,
      tier: route?.tier ?? null,
      jobRepo: route?.repo ?? merged.outcomeRepo,
      model: route?.model ?? null,
      workClass: merged.jobId !== null ? workClassByJob.get(merged.jobId) ?? null : null,
      area: foldJob?.area ?? null,
      authorLogin: merged.gh?.authorLogin ?? null,
      mergedAt: merged.mergedAtMs !== null ? new Date(merged.mergedAtMs).toISOString() : null,
      ttm_s: ttmLedger ?? derivedLead,
      ttmSource: ttmLedger !== null ? 'ledger' : derivedLead !== null ? 'derived' : null,
      durability,
      durabilityBasis: adverse?.basis ?? (durability === 'stable' ? 'window' : 'none'),
      durabilityConfidence: adverse?.confidence ?? null,
      checks: checks?.total ?? null,
      failedChecks: checks?.failed ?? null,
      checkState: checks === null || checks.pending > 0 ? 'unknown' : checks.failed > 0 ? 'failed-checks' : 'clean',
      jobFinishFailed: finish ? finish.failed : null,
    };
    entries.push({
      pr,
      lane: route?.lane ?? 'unattributed',
      tier: route?.tier ?? 'unattributed',
      laneTier: `${route?.lane ?? 'unattributed'}:${route?.tier ?? 'unattributed'}`,
      repo: merged.repo,
      model: route?.model ?? 'unattributed',
      workClass: pr.workClass ?? 'unattributed',
      area: foldJob?.area ?? 'unattributed',
      author: merged.gh?.authorLogin?.toLowerCase() ?? 'unknown',
    });
  }

  // --- groups ---------------------------------------------------------------------
  const adverseOf = (d: MergeDurability): boolean => d === 'reverted' || d === 'regressed' || d === 'followed-up';
  const groups: Record<GroupDim, Map<string, GroupAcc>> = {
    lane: new Map(), tier: new Map(), laneTier: new Map(), repo: new Map(), model: new Map(), workClass: new Map(), area: new Map(), author: new Map(),
  };
  const bump = (dim: keyof typeof groups, name: string): GroupAcc => {
    const map = groups[dim];
    let g = map.get(name);
    if (!g) { g = newGroup(name); map.set(name, g); }
    return g;
  };

  // Windowed activity counters: lane/tier/model come from the row itself,
  // or from the producing job's latest routing row for publish/outcome rows.
  // work_class has no jobs-ledger field — it joins through the job's newest
  // market route_decision receipt, the same per-job map the cohort uses.
  // area resolves through the job's standing batch_claim label the same way.
  for (const a of fold.activity) {
    const lane = a.lane ?? 'unattributed';
    const tier = a.tier ?? 'unattributed';
    const model = a.model ?? 'unattributed';
    const workClass = (a.jobId !== null ? workClassByJob.get(a.jobId) : undefined) ?? 'unattributed';
    const area = a.area ?? 'unattributed';
    // 'merged' rows are cohort evidence, not group counters — bumping
    // dims for them would mint all-zero group rows.
    if (a.kind === 'merged') continue;
    const dims = [bump('lane', lane), bump('tier', tier), bump('laneTier', `${lane}:${tier}`), bump('model', model), bump('workClass', workClass), bump('area', area)];
    if (a.kind === 'launch') {
      for (const g of dims) g.launched++;
    }
    if (a.kind === 'finish') {
      for (const g of dims) {
        g.finished++;
        if (a.failed) g.failedFinishes++;
        if (a.empty) g.emptyFinishes++;
      }
    }
    if (a.kind === 'publish') {
      for (const g of dims) g.published++;
    }
    if (a.kind === 'closed') {
      for (const g of dims) g.closed++;
    }
  }

  // Merged cohort: durability, timing and check evidence per group.
  for (const entry of entries) {
    const { pr } = entry;
    const attributed = pr.jobId !== null;
    for (const dim of ['lane', 'tier', 'laneTier', 'repo', 'model', 'workClass', 'area', 'author'] as const) {
      // Lane, tier, model, work class and batch area describe fleet
      // executor machinery and skip merges with no jobs-ledger job. Repo
      // and author cover the whole cohort — community PRs carry author
      // evidence the ledger never records.
      if (dim !== 'repo' && dim !== 'author' && !attributed) continue;
      const name = {
        lane: entry.lane,
        tier: entry.tier,
        laneTier: entry.laneTier,
        repo: entry.repo,
        model: entry.model,
        workClass: entry.workClass,
        area: entry.area,
        author: entry.author,
      }[dim];
      const g = bump(dim, name);
      g.merged++;
      if (pr.durability === 'stable') g.stable++;
      else if (pr.durability === 'reverted') g.reverted++;
      else if (pr.durability === 'regressed') g.regressed++;
      else if (pr.durability === 'followed-up') g.followedUp++;
      else if (pr.durability === 'pending') g.pending++;
      else g.unobserved++;
      if (pr.ttm_s !== null && pr.ttmSource === 'ledger') g._ttm.push(pr.ttm_s);
      if (pr.ttm_s !== null) g._lead.push(pr.ttm_s);
      if (pr.checkState === 'clean') { g.checks.clean++; if (adverseOf(pr.durability)) g.checks.adverseWithClean++; }
      else if (pr.checkState === 'failed-checks') { g.checks.failedChecks++; if (adverseOf(pr.durability)) g.checks.adverseWithFailedChecks++; }
    }
  }

  const sortedGroups = (dim: keyof typeof groups): EvalGroupRow[] =>
    [...groups[dim].values()].map(finishGroup).sort((a, b) => a.name.localeCompare(b.name));

  // --- fleet-level rollups ----------------------------------------------------------
  const merges = { total: entries.length, attributed: 0, unattributed: 0, stable: 0, reverted: 0, regressed: 0, followedUp: 0, pending: 0, unobserved: 0 };
  const ttmLedger: number[] = [];
  const lead: number[] = [];
  const tallyCi = (bucket: Omit<EvalCiBucket, 'adverseRate'>, durability: MergeDurability): void => {
    bucket.merged++;
    const adverse = adverseOf(durability);
    if (adverse || durability === 'stable') bucket.resolved++;
    if (adverse) bucket.adverse++;
  };
  const ci = {
    measured: 0,
    unknown: 0,
    clean: { merged: 0, resolved: 0, adverse: 0 },
    failedChecks: { merged: 0, resolved: 0, adverse: 0 },
    jobFinishFailed: { merged: 0, resolved: 0, adverse: 0 },
  };
  for (const { pr } of entries) {
    if (pr.jobId) merges.attributed++; else merges.unattributed++;
    if (pr.durability === 'stable') merges.stable++;
    else if (pr.durability === 'reverted') merges.reverted++;
    else if (pr.durability === 'regressed') merges.regressed++;
    else if (pr.durability === 'followed-up') merges.followedUp++;
    else if (pr.durability === 'pending') merges.pending++;
    else merges.unobserved++;
    if (pr.ttm_s !== null && pr.ttmSource === 'ledger') ttmLedger.push(pr.ttm_s);
    if (pr.ttm_s !== null) lead.push(pr.ttm_s);
    if (pr.checkState !== 'unknown') {
      ci.measured++;
      const bucket = pr.checkState === 'clean' ? ci.clean : ci.failedChecks;
      tallyCi(bucket, pr.durability);
    } else ci.unknown++;
    if (pr.jobFinishFailed === true) {
      tallyCi(ci.jobFinishFailed, pr.durability);
    }
  }
  const jobsCounts = { launched: 0, finished: 0, failedFinishes: 0, emptyFinishes: 0, published: 0, merged: 0, closed: 0 };
  for (const a of fold.activity) {
    if (a.kind === 'launch') jobsCounts.launched++;
    else if (a.kind === 'finish') { jobsCounts.finished++; if (a.failed) jobsCounts.failedFinishes++; if (a.empty) jobsCounts.emptyFinishes++; }
    else if (a.kind === 'publish') jobsCounts.published++;
    else if (a.kind === 'merged') jobsCounts.merged++;
    else if (a.kind === 'closed') jobsCounts.closed++;
  }

  const resolved = merges.stable + merges.reverted + merges.regressed + merges.followedUp;
  const rate = (a: number, n: number): number | null => (n > 0 ? a / n : null);
  const cleanRate = rate(ci.clean.adverse, ci.clean.resolved);
  const failedRate = rate(ci.failedChecks.adverse, ci.failedChecks.resolved);
  const direction: FleetEvalReport['ci']['direction'] =
    cleanRate === null || failedRate === null ? 'insufficient-data'
    : failedRate > cleanRate ? 'failed-checks-more-adverse'
    : failedRate < cleanRate ? 'clean-more-adverse'
    : 'even';

  const ranked = (['lane', 'tier', 'laneTier', 'repo', 'model', 'workClass', 'area', 'author'] as const).flatMap((dim) =>
    sortedGroups(dim)
      .filter((g) => g.durability.resolved > 0)
      .map((g) => ({
        kind: rankKind(dim),
        name: g.name,
        resolved: g.durability.resolved,
        durabilityRate: g.durability.rate!,
        lowerBound: g.durability.ci95?.[0] ?? g.durability.rate!,
      })))
    .sort((a, b) => b.lowerBound - a.lowerBound || b.resolved - a.resolved || a.name.localeCompare(b.name));

  const jobsSource = jobsRead === null ? 'missing'
    : fold.counts.ignored > 0 ? 'degraded' : 'healthy';
  const prsState = (input.prsTexts ?? []).length === 0 ? 'absent'
    : ghIgnored > 0 ? 'degraded' : 'healthy';
  const obsSource = input.observations == null ? 'disabled' : input.observations.sourceState;
  const seatsRead = input.communitySeats ?? null;
  const seatsSource: FleetEvalReport['sources']['communitySeats']['state'] =
    seatsRead === null ? 'unreported' : seatsRead.state;

  return {
    schema: FLEET_EVAL_REPORT_SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    window: {
      days: windowDays,
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
    },
    sources: {
      jobs: { state: jobsSource, truncated: jobsRead?.truncated ?? false, rows: fold.counts.rows, events: fold.counts.events, ignored: fold.counts.ignored },
      pullRequests: {
        state: prsState, files: (input.prsTexts ?? []).length,
        rows: ghRows.length, mergedRows: ghMerged.length, ignored: ghIgnored,
      },
      observations: { state: obsSource, rows: input.observations?.rows.length ?? 0 },
      communitySeats: {
        state: seatsSource,
        truncated: seatsRead?.truncated ?? false,
        ignored: seatsRead?.ignored_rows ?? null,
      },
      market: {
        state: marketState,
        truncated: marketTruncated,
        classifiedJobs: workClassByJob.size,
      },
      revertLedger: {
        state: input.revertJoin == null ? 'unreported' : input.revertJoin.ledgerState,
      },
      redMaster: {
        state: input.breakageJoin == null ? 'unreported' : input.breakageJoin.state,
        truncated: input.breakageJoin?.truncated ?? false,
      },
    },
    jobs: jobsCounts,
    merges: {
      ...merges,
      resolved,
      fleetIQ: resolved > 0 ? Math.round((merges.stable / resolved) * 1000) / 10 : null,
      fleetIqCi95: wilsonInterval(merges.stable, resolved),
    },
    timeToMerge: timeStats(ttmLedger),
    mergeLead: timeStats(lead),
    ci: {
      measured: ci.measured,
      unknown: ci.unknown,
      clean: { ...ci.clean, adverseRate: cleanRate },
      failedChecks: { ...ci.failedChecks, adverseRate: failedRate },
      jobFinishFailed: { ...ci.jobFinishFailed, adverseRate: rate(ci.jobFinishFailed.adverse, ci.jobFinishFailed.resolved) },
      direction,
    },
    byLane: sortedGroups('lane'),
    byTier: sortedGroups('tier'),
    byLaneTier: sortedGroups('laneTier'),
    byRepo: sortedGroups('repo'),
    byModel: sortedGroups('model'),
    byWorkClass: sortedGroups('workClass'),
    byArea: sortedGroups('area'),
    byAuthor: sortedGroups('author'),
    ranked,
    pullRequests: entries.map((e) => e.pr).sort((a, b) => a.url.localeCompare(b.url)),
    // The section reports only a 'read' journal: 'missing'/'unreadable'/
    // 'not-file' carry no tallies, and 'unreported' means the caller never
    // supplied a read — sources.communitySeats.state keeps the distinction.
    communitySeats: seatsRead !== null && seatsRead.state === 'read'
      ? {
          windowDays: seatsRead.window_days,
          since: seatsRead.since,
          seats: seatsRead.seats,
          areas: seatsRead.areas,
          coverage: seatsRead.coverage,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Human output
// ---------------------------------------------------------------------------

const pct = (value: number | null): string => (value === null ? 'unknown' : `${(value * 100).toFixed(1)}%`);

export function formatFleetEvalReport(report: FleetEvalReport): string {
  const lines: string[] = [];
  const m = report.merges;
  lines.push(`Fleet IQ (${report.window.days}d, ${report.window.since.slice(0, 10)} → ${report.window.until.slice(0, 10)}): ` +
    (m.fleetIQ === null ? 'unknown — no resolved merges' : `${m.fleetIQ} durable (${m.stable} stable / ${m.resolved} resolved)`));
  lines.push(`Merged PRs: ${m.total} (${m.attributed} fleet-attributed, ${m.unattributed} unattributed) — ` +
    `${m.reverted} reverted, ${m.regressed} regressed, ${m.followedUp} followed-up, ${m.pending} pending, ${m.unobserved} unobserved`);
  lines.push(`Time to merge: ${report.timeToMerge.measured ? `median ${report.timeToMerge.median_s}s, p90 ${report.timeToMerge.p90_s}s (${report.timeToMerge.measured} measured)` : 'no ledger ttm samples'}; ` +
    `merge lead: ${report.mergeLead.measured ? `median ${report.mergeLead.median_s}s, p90 ${report.mergeLead.p90_s}s` : 'unmeasured'}`);
  const ci = report.ci;
  lines.push(`CI correlation: ${ci.measured ? `clean ${pct(ci.clean.adverseRate)} adverse (${ci.clean.resolved}/${ci.clean.merged} resolved), failed-checks ${pct(ci.failedChecks.adverseRate)} adverse (${ci.failedChecks.resolved}/${ci.failedChecks.merged} resolved) — ${ci.direction}` : 'no check data'}; unknown ${ci.unknown}; ` +
    `job-finish-failed ${pct(ci.jobFinishFailed.adverseRate)} adverse (${ci.jobFinishFailed.resolved}/${ci.jobFinishFailed.merged} resolved)`);
  for (const [label, rows] of [['By lane', report.byLane], ['By tier', report.byTier], ['By model', report.byModel], ['By work class', report.byWorkClass], ['By area', report.byArea], ['By author', report.byAuthor]] as const) {
    if (rows.length === 0) continue;
    lines.push(label + ':');
    for (const g of rows) {
      lines.push(`  ${g.name}: ${g.merged} merged, ${pct(g.durability.rate)} durable (${g.durability.resolved} resolved), ` +
        `${g.reverted} reverted, ${g.regressed + g.followedUp} follow-up/regressed` +
        (g.ttm.measured ? `, ttm median ${g.ttm.median_s}s` : ''));
    }
  }
  if (report.ranked.length > 0) {
    lines.push('Most durable (Wilson lower bound): ' +
      report.ranked.slice(0, 5).map((r) => `${r.name} ${pct(r.durabilityRate)} n=${r.resolved}`).join(', '));
  }
  const seats = report.communitySeats;
  if (seats !== null) {
    lines.push(`Community seats (outside-PR outcome journal, ${seats.windowDays}d — non-fleet merges and unmerged closures per recorded agent attribution; 'unknown' never counts as kept or reverted):`);
    if (seats.seats.length === 0) {
      lines.push('  no outside merges or closures journaled inside the window');
    } else {
      for (const s of seats.seats) {
        const ttm = s.ttm_known === 0 ? 'unknown' : `${s.ttm_minutes_mean}m mean over ${s.ttm_known}`;
        const reviews = s.reviews_known === 0 ? 'unknown'
          : `${s.reviewed} reviewed/${s.unreviewed} unreviewed/${s.approved} approved/${s.changes_requested} changes-requested/${s.review_required} review-required over ${s.reviews_known}`;
        const seatCi = s.ci_known === 0 ? 'unknown'
          : `${s.ci_passed} green/${s.ci_failed} red/${s.ci_pending} pending/${s.ci_none} no-checks over ${s.ci_known}`;
        const diff = s.diff_known === 0 ? 'unknown'
          : `${s.diff_lines_mean} lines/${s.diff_files_mean} files mean over ${s.diff_known}`;
        const closure = s.closed === 0 ? ''
          : `, closed-ttc ${s.closed_ttc_known === 0 ? 'unknown' : `${s.closed_ttc_minutes_mean}m mean over ${s.closed_ttc_known}`}` +
            `, closed-reviews ${s.closed_reviews_known === 0 ? 'unknown'
              : `${s.closed_reviewed} reviewed/${s.closed_unreviewed} unreviewed/${s.closed_approved} approved/${s.closed_changes_requested} changes-requested/${s.closed_review_required} review-required over ${s.closed_reviews_known}`}` +
            `, closed-ci ${s.closed_ci_known === 0 ? 'unknown'
              : `${s.closed_ci_passed} green/${s.closed_ci_failed} red/${s.closed_ci_pending} pending/${s.closed_ci_none} no-checks over ${s.closed_ci_known}`}` +
            `, closed-diff ${s.closed_diff_known === 0 ? 'unknown'
              : `${s.closed_diff_lines_mean} lines/${s.closed_diff_files_mean} files mean over ${s.closed_diff_known}`}`;
        const durability = `durability ${pct(s.durability.rate)} (${s.durability.resolved} resolved)`;
        lines.push(`  ${s.agent ?? 'unattributed'}${s.model !== null ? `/${s.model}` : ''}: ${s.prs} merged (${s.kept} kept/${s.reverted} reverted/${s.unknown} unknown), ` +
          `${durability}, ${s.closed} closed-unmerged${closure}, ${s.repos} repos, ttm ${ttm}, reviews ${reviews}, ci ${seatCi}, diff ${diff}`);
      }
      const areas = seats.areas;
      if (areas.cells.length > 0) {
        lines.push('  community areas (journaled file-path labels; a submission touching several areas counts once per label):');
        for (const a of areas.cells) {
          lines.push(`    ${a.area}: ${a.prs} merged (${a.kept} kept/${a.reverted} reverted/${a.unknown} unknown), ${a.closed} closed-unmerged, ${a.agents} agent${a.agents === 1 ? '' : 's'}`);
        }
      }
      const areaUnknown = areas.unknown ?? 0;
      const areaEmpty = areas.empty ?? 0;
      if (areas.cells.length > 0 || areaUnknown > 0 || areaEmpty > 0) {
        lines.push(`  area coverage: ${areaUnknown} submission(s) carried no area evidence, ${areaEmpty} recorded no directory surface`);
      }
    }
    const seatSrc = report.sources.communitySeats;
    if (seatSrc.truncated) {
      lines.push('  community-seat coverage: retained tail only; seat counts cover the newest bytes');
    }
    if ((seatSrc.ignored ?? 0) > 0) {
      lines.push(`  community-seat coverage: ${seatSrc.ignored} journal lines failed validation and were not joined`);
    }
    const coverage = seats.coverage;
    if (coverage !== null) {
      lines.push(`  community-seat coverage: newest outside-PR scan ${coverage.scan_at}`);
      if (coverage.source_state !== 'healthy') {
        lines.push(`  community-seat coverage: newest scan row reports sourceState '${coverage.source_state}'`);
      }
      if (coverage.revert_ledger !== 'read') {
        lines.push(`  community-seat coverage: the standing revert ledger read as '${coverage.revert_ledger}' — 'unknown' verdicts never count toward kept or reverted`);
      }
      if (coverage.degraded_repos.length > 0) {
        lines.push(`  community-seat coverage: partial repo reads: ${coverage.degraded_repos.join(', ')}`);
      }
    }
  }
  lines.push(`Sources: jobs ${report.sources.jobs.state}${report.sources.jobs.truncated ? ' (truncated)' : ''}, gh export ${report.sources.pullRequests.state}, observations ${report.sources.observations.state}, community-seats ${report.sources.communitySeats.state}${report.sources.communitySeats.truncated ? ' (truncated)' : ''}, market ${report.sources.market.state}${report.sources.market.truncated ? ' (truncated)' : ''}`);
  return lines.join('\n');
}
