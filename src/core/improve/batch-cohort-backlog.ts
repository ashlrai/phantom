/**
 * Batch-session vs solo job outcome evidence → self-improvement
 * backlog items.
 *
 * contrib/mac/batcher.py groups related ready lines into one
 * RQ-BATCH-* session per repo and code area, and dispatchd.py records
 * the membership on every member's jobs.jsonl rows: `batch_claim`
 * stamps the shared session id in `batch` at claim time,
 * `task_outcome` restamps it at session reap, and a handed-off
 * member's `finish` row carries the same id in `bundle` (its
 * `.bundled-in` publish link — an explicit null on every other
 * finish). src/core/router/outcomes.ts folds those receipts onto
 * each router.outcome.v1 record as `batch` under the
 * newest-explicit-wins rule — a solo `claim` or a null-bundle finish
 * clears an earlier membership — so the fleet's own statement of
 * WHICH EXECUTION SHAPE produced each verdict finally reaches the
 * outcome fold.
 *
 * Until now nothing consumed it: batch-lifecycle-backlog.ts folds the
 * dispatch-events.log session tallies (releases, reaps, kept
 * worktrees) and batch-tuning-backlog.ts folds the lane size moves,
 * but neither joins batch membership to the per-job merge, revert,
 * CI, cost and wall verdicts — and no tally anywhere compared the
 * batched cohort against the solo cohort on the same recorded
 * evidence. "Do jobs that ran inside a shared batch session produce
 * held merges, clean CI and reasonable cost at the same rate as jobs
 * that ran solo — or does the batching machinery itself correlate
 * with worse outcomes" stayed unanswerable as recorded evidence.
 *
 * This feed folds the retained outcome window into the two cohorts
 * (foldBatchCohortOutcomes — the same per-cell tally shape the
 * router report's repo/arm/model/tier blocks use, plus the member's
 * recorded task_outcome word) and emits an item for each adverse
 * signal the recorded contrast crosses:
 *
 *  - Merge-rate gap. `merged === true` with `reverted !== true` is
 *    the fleet's held-merge verdict; `merged === false` a recorded
 *    close. When both cohorts carry enough resolved merge verdicts
 *    (>= BATCH_COHORT_MIN_RESOLVED each) and the batched cohort's
 *    held share trails the solo cohort's by at least
 *    BATCH_COHORT_MERGE_GAP, batching correlates with worse merge
 *    outcomes — session prompts that overreach one context, member
 *    specs too coupled for a shared session, lane or tier choices
 *    the batch path makes differently, or work batching selects for
 *    that was always marginal. The cohorts differ in composition by
 *    construction — the prompt says so and names the reproduce
 *    command rather than asserting causality.
 *
 *  - Member retry churn. A member's `task_outcome` word is its
 *    recorded end-of-session verdict: `done`/`skipped` handed the
 *    line to its own publish while `failed`/`deferred`/`unreported`
 *    requeued it to run solo — session capacity spent, member work
 *    not shipped through the batch. When at least
 *    BATCH_COHORT_MIN_TASK member words are recorded and the retry
 *    share beats the 0.4 complement of batcher.tune()'s own 0.6
 *    done+skipped completion bar — the same ratio the tuner shrinks
 *    batch size on — sessions are spending members without converting
 *    them: prompts the session cannot finish inside its wall budget,
 *    member specs that need solo context, or grouping that batches
 *    unrelated work into one checklist.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a cohort.
 *  - `batch` is the recorded session receipt only. An outcome joins
 *    the batched cohort when `batch` is non-null — the standing
 *    claim's, reap's or publish handoff's usable RQ-BATCH-* id; the
 *    solo cohort counts outcomes whose standing receipt is absent
 *    AND whose `repo` cell recorded a fleet repo label (the
 *    dispatchd dialect — node-runner and session-pool outcomes carry
 *    no repo cell and join neither cohort, counted as unattributed).
 *    A member whose batch receipts aged out of the retained tail
 *    reads as solo — a recorded floor, never a guessed cohort — and
 *    unbatched work honestly lands in solo.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded; `merge_rate`, every `*_rate`
 *    and every `*_mean` stays null when its own denominator recorded
 *    nothing — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Recurring means the recorded bars above, nothing looser: a thin
 *    cohort, a sub-gap rate difference or a lucky task_outcome mix
 *    never queues a session, and a truncated tail read marks every
 *    quoted count a recorded floor, not a total.
 *  - Fleet machinery only: the ledgers describe this install's
 *    dispatch and merge record and carry no repository column of
 *    their own, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the signal identity —
 *    never counts, rates or timestamps — so a refresh re-derives the
 *    same id while the signal holds, a recovered fleet simply stops
 *    re-adding, and quoted tallies never spawn twin items.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the batch/bundle
 *    provenance and the reproduce command are named, degraded side
 *    ledgers are called out, and the brief names the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeEvidenceRow,
  type RouterOutcomeRead,
} from '../router/outcomes.js';

/** Items one call may emit; the cohort pair is bounded by construction. */
export const BATCH_COHORT_BACKLOG_MAX_ITEMS = 4;
const BATCH_COHORT_ITEM_HARD_MAX = 10;
/**
 * Merge-gap bar: both cohorts need at least this many resolved merge
 * verdicts before their rates compare — below it a handful of closes
 * or merges makes any gap noise — and the batched held share must
 * trail the solo held share by at least BATCH_COHORT_MERGE_GAP.
 */
export const BATCH_COHORT_MIN_RESOLVED = 8;
export const BATCH_COHORT_MERGE_GAP = 0.25;
/**
 * Member-retry bar: at least this many recorded task_outcome words
 * before the retry share means anything, with the retry words
 * (failed/deferred/unreported — the requeue half of the member
 * vocabulary) above the 0.4 complement of batcher.tune()'s own 0.6
 * done+skipped completion shrink bar.
 */
export const BATCH_COHORT_MIN_TASK = 8;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: outcome evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Ledger-recorded task_outcome words are the producer's closed vocabulary; anything else is unrecognized. */
const TASK_OUTCOME_WORDS = new Set(['done', 'skipped', 'failed', 'deferred', 'unreported']);

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Fold — the batched and solo cohorts over the retained outcome window
// ---------------------------------------------------------------------------

export type BatchCohortName = 'batched' | 'solo';

export interface BatchCohortTally {
  /** Which execution shape the cell counts: members carrying a recorded batch-session receipt, or outcomes with none. */
  cohort: BatchCohortName;
  /** Outcomes in the retained window in this cohort. */
  jobs: number;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those, outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean recorded cost_usd over cost_known; null when none recorded. */
  cost_usd_mean: number | null;
  /** Of those, outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known; null when none recorded. */
  wall_s_mean: number | null;
  /** Of those, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
  /** Of those, outcomes whose member `task_outcome` row recorded a recognized end-of-session word (batched members only — solo jobs record none). */
  task_known: number;
  /** task_outcome === 'done'. */
  task_done: number;
  /** task_outcome === 'skipped'. */
  task_skipped: number;
  /** task_outcome === 'failed'. */
  task_failed: number;
  /** task_outcome === 'deferred'. */
  task_deferred: number;
  /** task_outcome === 'unreported'. */
  task_unreported: number;
  /** Distinct recorded repo labels (`repo` non-null) the cohort's outcomes carried — the composition caveat beside every rate. */
  repos_known: number;
}

export interface BatchCohortOutcomes {
  /** Outcomes carrying a standing recorded batch-session receipt (`batch` non-null). */
  batched: BatchCohortTally;
  /**
   * Outcomes with no standing batch receipt whose `repo` cell recorded
   * a fleet repo label — the dispatchd dialect's unbatched work.
   * Members whose batch evidence aged out of the retained tail read
   * here too: a recorded floor, never a guessed cohort.
   */
  solo: BatchCohortTally;
  /** Outcomes in neither cohort — no batch receipt and no recorded repo cell (node-runner, session-pool and other non-dispatchd dialects). */
  unattributed: number;
}

interface CohortCell {
  jobs: number;
  resolved: number;
  held: number;
  reverted: number;
  ciKnown: number;
  ciPass: number;
  costKnown: number;
  costSum: number;
  wallKnown: number;
  wallSum: number;
  emptyKnown: number;
  empty: number;
  taskKnown: number;
  taskDone: number;
  taskSkipped: number;
  taskFailed: number;
  taskDeferred: number;
  taskUnreported: number;
  repos: Set<string>;
}

const emptyCell = (): CohortCell => ({
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0,
  taskKnown: 0, taskDone: 0, taskSkipped: 0, taskFailed: 0, taskDeferred: 0, taskUnreported: 0,
  repos: new Set<string>(),
});

const tally = (cohort: BatchCohortName, c: CohortCell): BatchCohortTally => ({
  cohort,
  jobs: c.jobs,
  resolved: c.resolved,
  held: c.held,
  reverted: c.reverted,
  merge_rate: c.resolved === 0 ? null : round6(c.held / c.resolved),
  ci_first_pass_known: c.ciKnown,
  ci_first_pass_rate: c.ciKnown === 0 ? null : round6(c.ciPass / c.ciKnown),
  cost_known: c.costKnown,
  cost_usd_mean: c.costKnown === 0 ? null : round6(c.costSum / c.costKnown),
  wall_known: c.wallKnown,
  wall_s_mean: c.wallKnown === 0 ? null : round6(c.wallSum / c.wallKnown),
  empty_known: c.emptyKnown,
  empty: c.empty,
  empty_rate: c.emptyKnown === 0 ? null : round6(c.empty / c.emptyKnown),
  task_known: c.taskKnown,
  task_done: c.taskDone,
  task_skipped: c.taskSkipped,
  task_failed: c.taskFailed,
  task_deferred: c.taskDeferred,
  task_unreported: c.taskUnreported,
  repos_known: c.repos.size,
});

const foldCell = (c: CohortCell, o: RouterOutcome): void => {
  c.jobs += 1;
  if (o.repo !== null) c.repos.add(o.repo);
  if (o.merged !== null) {
    c.resolved += 1;
    if (o.merged) {
      if (o.reverted === true) c.reverted += 1;
      else c.held += 1;
    }
  }
  if (o.ci_first_pass !== null) { c.ciKnown += 1; if (o.ci_first_pass) c.ciPass += 1; }
  if (o.cost_usd !== null) { c.costKnown += 1; c.costSum += o.cost_usd; }
  if (o.wall_s !== null) { c.wallKnown += 1; c.wallSum += o.wall_s; }
  if (o.empty !== null) { c.emptyKnown += 1; if (o.empty) c.empty += 1; }
  if (o.task_outcome !== null && TASK_OUTCOME_WORDS.has(o.task_outcome)) {
    c.taskKnown += 1;
    if (o.task_outcome === 'done') c.taskDone += 1;
    else if (o.task_outcome === 'skipped') c.taskSkipped += 1;
    else if (o.task_outcome === 'failed') c.taskFailed += 1;
    else if (o.task_outcome === 'deferred') c.taskDeferred += 1;
    else c.taskUnreported += 1;
  }
};

/**
 * Pure: split an outcome set into the batched and solo cohorts and
 * tally each — the retained jobs-ledger window `readRouterOutcomes`
 * folds. Every rate and mean carries its own recorded denominator
 * and stays null when that denominator is zero — unknown never
 * becomes zero.
 */
export function foldBatchCohortOutcomes(outcomes: readonly RouterOutcome[]): BatchCohortOutcomes {
  const batched = emptyCell();
  const solo = emptyCell();
  let unattributed = 0;
  for (const o of outcomes) {
    if (o.batch !== null) foldCell(batched, o);
    else if (o.repo !== null) foldCell(solo, o);
    else unattributed += 1;
  }
  return { batched: tally('batched', batched), solo: tally('solo', solo), unattributed };
}

// ---------------------------------------------------------------------------
// Signal bars — the recorded-evidence thresholds the cohort contrast must cross
// ---------------------------------------------------------------------------

export interface BatchCohortSignals {
  /** The batched cohort's held-merge rate trails the solo cohort's by the recorded gap, both denominators deep enough to compare. */
  merge_gap: boolean;
  /** Recorded member task_outcome words show the retry share above batcher.tune()'s own completion complement. */
  member_retry: boolean;
}

/** Pure: which adverse signals the cohort tallies cross. */
export function batchCohortSignals(cohorts: BatchCohortOutcomes): BatchCohortSignals {
  const { batched, solo } = cohorts;
  const retry = batched.task_failed + batched.task_deferred + batched.task_unreported;
  return {
    merge_gap: batched.resolved >= BATCH_COHORT_MIN_RESOLVED
      && solo.resolved >= BATCH_COHORT_MIN_RESOLVED
      && batched.merge_rate !== null && solo.merge_rate !== null
      && solo.merge_rate - batched.merge_rate >= BATCH_COHORT_MERGE_GAP,
    member_retry: batched.task_known >= BATCH_COHORT_MIN_TASK
      && retry * 5 > batched.task_known * 2,
  };
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the batched cohort\'s recorded verdicts recovered on their own (a since-fixed batch prompt or member spec, a since-repaired session lane, a since-tuned batch size the tuner already moved), the adverse rows trace to a one-off incident the fleet already absorbed, the cause is owner-side state this repo does not own, or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. contrib/mac/dispatchd.py records batch membership three ways: `batch_claim` and `task_outcome` rows stamp the shared RQ-BATCH-* session id in `batch`, and a handed-off member\'s `finish` row carries the same id in `bundle` — an explicit null on every other finish. The fold keeps the newest receipt: a solo `claim` or a null-bundle finish clears an earlier membership, so `batch` non-null is the standing recorded batch-session link and `batch` null with a recorded repo cell is the unbatched cohort (members whose receipts aged out of the tail read as unbatched — a recorded floor, never a guessed cohort). `merged`/`reverted` are the standing merge and revert verdicts joined from the merge-events, reward-signal, authority and revert-outcomes ledgers; `task_outcome` is the member\'s recorded end-of-session word (done/skipped hand the line to its own publish; failed/deferred/unreported requeue it solo).';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job carrying the `batch` field; split the records into `batch` non-null (batched) and `batch` null with a recorded `repo` (unbatched), then tally jobs, resolved (merged non-null), held (merged true, reverted not true), reverted (merged true, reverted true), the recorded empty verdicts and the task_outcome words per cohort — every rate over its own recorded denominator, unknown staying unknown.';

/** Ledger health worth naming in a prompt: a degraded side ledger means the quoted tallies are recorded floors. */
function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.spend_state !== 'read') parts.push(`the spend ledger is ${read.spend_state}, so cost_usd tallies are unrecorded`);
  if (read.merge_events_state !== 'read') parts.push(`the merge-events ledger is ${read.merge_events_state}, so merge-verdict tallies are unrecorded`);
  if (read.reward_state !== 'read') parts.push(`the reward-signal ledger is ${read.reward_state}, so reward-joined merge/cost evidence is unrecorded`);
  if (read.revert_ledger_state !== 'read') parts.push(`the revert-outcomes ledger is ${read.revert_ledger_state}, so scan-detected reverts are unrecorded`);
  if (read.authority_state !== 'read' && read.authority_state !== 'skipped') parts.push(`the authority ledger is ${read.authority_state}, so authority-joined reverts are unrecorded`);
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}

function round(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

/** `rate=share(known)` over a recorded rate; 'unknown' when the fold recorded no denominator — never a guessed zero. */
function rateText(rate: number | null, known: number, label: string): string {
  return rate === null ? `${label}=unknown` : `${label}=${rate}(${known} known)`;
}

/** One cohort's recorded tallies in a compact line every prompt quotes — denominators named, unknowns never zero-filled. */
function talliesText(cell: BatchCohortTally): string {
  const parts = [
    `jobs=${cell.jobs}`,
    `repos=${cell.repos_known}`,
    `resolved=${cell.resolved}`,
    `held=${cell.held}`,
    `reverted=${cell.reverted}`,
    rateText(cell.merge_rate, cell.resolved, 'merge_rate'),
    rateText(cell.ci_first_pass_rate, cell.ci_first_pass_known, 'ci_first_pass'),
    cell.cost_usd_mean === null ? 'cost_usd=unknown' : `cost_usd=${round(cell.cost_usd_mean)}(${cell.cost_known} known)`,
    cell.wall_s_mean === null ? 'wall_s=unknown' : `wall_s=${round(cell.wall_s_mean)}(${cell.wall_known} known)`,
    rateText(cell.empty_rate, cell.empty_known, 'empty'),
  ];
  if (cell.task_known > 0) {
    parts.push(`task_outcome=done:${cell.task_done},skipped:${cell.task_skipped},failed:${cell.task_failed},deferred:${cell.task_deferred},unreported:${cell.task_unreported}(${cell.task_known} known)`);
  }
  return `${cell.cohort}: ${parts.join(' ')}`;
}

/** The recorded member task_outcome mix as prompt context — session verdicts the merge tallies cannot see. */
function taskText(cell: BatchCohortTally): string {
  if (cell.task_known === 0) return '';
  const retry = cell.task_failed + cell.task_deferred + cell.task_unreported;
  return ` The batched members' recorded task_outcome words: done ${cell.task_done}, skipped ${cell.task_skipped}, failed ${cell.task_failed}, deferred ${cell.task_deferred}, unreported ${cell.task_unreported} of ${cell.task_known} recorded — ${retry} requeued back to solo.`;
}

function mergeGapPrompt(cohorts: BatchCohortOutcomes, read: RouterOutcomeRead, partial: boolean): string {
  const { batched, solo } = cohorts;
  const gap = (solo.merge_rate ?? 0) - (batched.merge_rate ?? 0);
  const lead = `Jobs that ran inside batch sessions keep trailing solo jobs on held merges — the batched cohort's merge_rate=${batched.merge_rate}(${batched.resolved} resolved) sits ${round(gap)} below the solo cohort's merge_rate=${solo.merge_rate}(${solo.resolved} resolved) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The gap is evidence, not the defect — the cohorts differ in composition by construction (the batcher selects which ready lines group together, and members whose batch receipts aged out of the tail read as solo), so what is in scope is whether the recorded contrast has a machinery cause: the shared batch prompt or session wall budget members cannot finish inside, member specs too coupled for one checklist, lane or tier choices the batch path makes differently than solo dispatch, or batcher grouping that batches work solo handles better. Check whether the gap clusters on particular batch lanes, repos or task_outcome words before changing anything; the batch machinery itself is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies — ${talliesText(batched)}; ${talliesText(solo)}.${taskText(batched)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function memberRetryPrompt(cohorts: BatchCohortOutcomes, read: RouterOutcomeRead, partial: boolean): string {
  const { batched } = cohorts;
  const retry = batched.task_failed + batched.task_deferred + batched.task_unreported;
  const lead = `Batch sessions keep spending members without shipping their work — ${retry} of ${batched.task_known} recorded member task_outcome words ended failed, deferred or unreported (the requeue half of the vocabulary) inside the retained outcome window, above the completion complement batcher.tune() shrinks batch size on, the self-improvement work this backlog exists for.`;
  const scope = `The retry words are evidence, not the defect — what is in scope is why sessions keep failing to convert members: the shared batch prompt or checklist format members cannot satisfy inside the session wall budget, member specs that need solo context a shared session cannot give, grouping that batches unrelated ready lines into one session, or member_prepared failures demoting claimed-done members to deferred. Check whether the retry words cluster on particular batch lanes, repos, areas or job families — and whether the tuner's own size moves already responded — before changing anything; the batch machinery itself is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies — ${talliesText(batched)}; ${talliesText(cohorts.solo)}.${taskText(batched)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function mergeGapItem(cohorts: BatchCohortOutcomes, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const title = 'Batched jobs trail solo jobs on held merges';
  const id = `batch-cohort-merge-gap-${sha('batch-cohort:merge-gap')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: mergeGapPrompt(cohorts, read, partial),
    area: 'batch-cohort-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function memberRetryItem(cohorts: BatchCohortOutcomes, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const title = 'Batch sessions keep requeueing members instead of handing them off';
  const id = `batch-cohort-member-retry-${sha('batch-cohort:member-retry')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: memberRetryPrompt(cohorts, read, partial),
    area: 'batch-cohort-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface BatchCohortBacklogOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** ASHLR home root override for the ashlarDir-rooted ledger joins (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
  /** Most items one call emits (default BATCH_COHORT_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for the cohort contrast the outcome fold now carries —
 * a batched-vs-solo held-merge gap or a member task_outcome retry
 * share above the tuner's own completion complement. Total: any read
 * or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function batchCohortBacklogItems(opts: BatchCohortBacklogOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const read = await readRouterOutcomes({
      runsDir,
      ...(opts.ashlarDir !== undefined ? { ashlarDir: opts.ashlarDir } : {}),
      ...(opts.authorityEvidence !== undefined ? { authorityEvidence: opts.authorityEvidence } : {}),
    });
    // 'read' is the only trustworthy state: every other ledger state is
    // an unknown outcome set, and unknown never becomes a cohort.
    if (read.state !== 'read') return [];
    const cohorts = foldBatchCohortOutcomes(read.outcomes);
    const signals = batchCohortSignals(cohorts);
    if (!signals.merge_gap && !signals.member_retry) return [];
    // A truncated tail or degraded side ledger can only hide rows — the
    // counts are recorded floors, so prompts say so.
    const partial = read.truncated
      || read.spend_state !== 'read' || read.market_state !== 'read'
      || read.empty_tag_state !== 'read' || read.merge_events_state !== 'read'
      || read.revert_ledger_state !== 'read' || read.reward_state !== 'read'
      || read.launch_cost_state !== 'read' || read.cross_review_state !== 'read'
      || read.review_signal_state !== 'read';
    const limit = Math.max(1, Math.min(opts.limit ?? BATCH_COHORT_BACKLOG_MAX_ITEMS, BATCH_COHORT_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    if (signals.merge_gap) items.push(mergeGapItem(cohorts, repo, read, partial));
    if (signals.member_retry) items.push(memberRetryItem(cohorts, repo, read, partial));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
