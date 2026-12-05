/**
 * Launch-time host-pressure outcome evidence → self-improvement backlog
 * items.
 *
 * contrib/mac/dispatchd.py's `mem()` reads the dispatching Mac's memory
 * posture once per tick — the macOS `memory_pressure` free percentage
 * and the `vm.swapusage` used figure — and stamps both on every `launch`
 * receipt the tick's claim loop writes to metrics/jobs.jsonl, alongside
 * the job id, lane, tier and model. src/core/router/outcomes.ts folds
 * that pair onto each router.outcome.v1 record as
 * `launch_mem_free_pct`/`launch_swap_gb` under the newest-launch-stands
 * rule, so the host resource posture each job's last recorded dispatch
 * ran under finally reaches the outcome fold instead of stopping at the
 * ledger row.
 *
 * Until now nothing consumed it there: `phm fleet vitals`, the memory
 * guard and the swapout ledger all measure host pressure LIVE or in
 * aggregate — the guard's MEMORY_GUARD constants are explicitly
 * UNMEASURED pending outcome evidence — but no fold ever joined the
 * recorded launch posture to the per-job merge, CI, cost and wall
 * verdicts. So "do jobs dispatched while the host's recorded free
 * memory sat below the fleet's own low line — or its swap past the
 * backstop — produce held merges and diffs at the same rate as jobs
 * dispatched into headroom" stayed unanswerable as recorded evidence,
 * and the admission-control machinery (loadgate, memory guard, lane
 * holds, the work market's resource posture) tuned on live readings
 * with no outcome feedback.
 *
 * This feed folds the retained outcome window into two cohorts —
 * `pressured` (a recorded severe leg: free memory below
 * MEMORY_GUARD.lowFreePct or swap above MEMORY_GUARD.swapBackstopGb,
 * the same lines src/core/resources/lane-autopilot.ts's
 * memoryAllowsRaise enforces) and `unpressured` (recorded vitals, no
 * severe leg) — and emits an item for each adverse contrast the
 * recorded bars cross:
 *
 *  - Held-merge gap. Both cohorts carry enough resolved merge verdicts
 *    (>= LAUNCH_PRESSURE_MIN_RESOLVED each) and the pressured cohort's
 *    held share trails the unpressured cohort's by at least
 *    LAUNCH_PRESSURE_MERGE_GAP — the same 0.25 gap bar the
 *    batch-vs-solo cohort feed applies. Jobs launched under recorded
 *    host pressure keep failing to ship what jobs launched into
 *    headroom ship.
 *
 *  - Empty-finish gap. Both cohorts carry enough recorded finish
 *    verdicts (>= LAUNCH_PRESSURE_MIN_EMPTY_KNOWN each), the pressured
 *    cohort records at least LAUNCH_PRESSURE_MIN_EMPTY absolute
 *    no-diff finishes, and its empty share leads the unpressured
 *    cohort's by at least LAUNCH_PRESSURE_EMPTY_GAP — runs that
 *    consumed dispatch slots under pressure and produced nothing
 *    publishable at a materially higher rate.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a cohort.
 *  - The vitals are the recorded launch receipt only. An outcome joins
 *    a cohort when at least one of `launch_mem_free_pct`/
 *    `launch_swap_gb` is non-null — the standing launch row's bounded
 *    readings; outcomes whose launches recorded no usable host
 *    readings (pre-vitals ledger rows, node-pool and remote-executor
 *    dialects whose `launch` events carry no host fields, batch
 *    members — the shared RQ-BATCH-* wrapper's launch row is session
 *    infrastructure the fold never sees — and claimed-but-never-
 *    launched jobs) join no cohort and count only in `unrecorded`, a
 *    recorded floor, never a guessed posture.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded; `merge_rate`, every `*_rate`
 *    and every `*_mean` stays null when its own denominator recorded
 *    nothing — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - The readings are tick-level and host-level: every launch one tick
 *    makes shares that tick's `mem()` sample, so the cohorts are
 *    "jobs dispatched during pressured ticks" versus "jobs dispatched
 *    during clean ticks" — launches cluster in time, and period effects
 *    (a CI-flaky stretch, a merge storm, a since-fixed host fault)
 *    confound the contrast exactly like the batch cohorts' selection
 *    effects. The bars demand recurring AND material gaps, nothing
 *    looser, and a truncated tail read marks every quoted count a
 *    recorded floor, not a total.
 *  - The vitals describe the dispatching host, not every executor:
 *    the devin lane's work runs in its cloud and the node pool's rows
 *    carry no readings at all, so `lanes_known`/`repos_known` report
 *    the recorded composition beside every rate and the prompt names
 *    the caveat rather than assuming the reading reached the worker.
 *  - Fleet machinery only: the ledgers describe this install's
 *    dispatch and merge record and carry no repository column of
 *    their own, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the signal identity —
 *    never counts, rates or timestamps — so a refresh re-derives the
 *    same id while the contrast stays material, a recovered contrast
 *    simply stops re-adding, and quoted tallies never spawn twin
 *    items.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the launch-row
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
import { MEMORY_GUARD } from '../resources/lane-autopilot.js';

/** Items one call may emit; the cohort pair is bounded by construction. */
export const LAUNCH_PRESSURE_BACKLOG_MAX_ITEMS = 4;
const LAUNCH_PRESSURE_ITEM_HARD_MAX = 25;
/**
 * Merge-gap bar: both cohorts need at least this many resolved merge
 * verdicts before a held-share contrast means anything — the same
 * floor the batch-vs-solo cohort feed applies — and the pressured
 * cohort's held share must trail the unpressured cohort's by at least
 * LAUNCH_PRESSURE_MERGE_GAP.
 */
export const LAUNCH_PRESSURE_MIN_RESOLVED = 8;
export const LAUNCH_PRESSURE_MERGE_GAP = 0.25;
/**
 * Empty-finish bar: both cohorts need at least this many recorded
 * finish verdicts (`empty` non-null), the pressured cohort records at
 * least LAUNCH_PRESSURE_MIN_EMPTY absolute no-diff finishes so one bad
 * run never queues work, and its empty share must lead the
 * unpressured cohort's by at least LAUNCH_PRESSURE_EMPTY_GAP.
 */
export const LAUNCH_PRESSURE_MIN_EMPTY_KNOWN = 6;
export const LAUNCH_PRESSURE_MIN_EMPTY = 3;
export const LAUNCH_PRESSURE_EMPTY_GAP = 0.25;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: outcome evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Fold — the pressured and unpressured cohorts over the retained outcome window
// ---------------------------------------------------------------------------

export type LaunchPressureCohortName = 'pressured' | 'unpressured';

export interface LaunchPressureTally {
  cohort: LaunchPressureCohortName;
  /** Outcomes in the retained window whose standing launch recorded usable host vitals and landed in this cohort. */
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
  /** Of those, outcomes carrying a recorded exit_code. */
  exit_known: number;
  /** Of those, workers recorded a nonzero exit status (signal exits stay recorded). */
  exit_nonzero: number;
  /** Of those, outcomes whose standing launch recorded a usable free-memory percentage. */
  free_known: number;
  /** Of those, outcomes whose standing launch recorded a usable swap figure. */
  swap_known: number;
  /** Of those, recorded swap_gb above MEMORY_GUARD.swapBackstopGb — the severe swap leg inside either cohort. */
  swap_over: number;
  /** Distinct recorded repo labels (`repo` non-null) the cohort's outcomes carried — the composition caveat beside every rate. */
  repos_known: number;
  /** Distinct recorded lane labels (`lane` non-null) the cohort's outcomes carried — the executor caveat beside every rate. */
  lanes_known: number;
}

export interface LaunchPressureOutcomes {
  pressured: LaunchPressureTally;
  unpressured: LaunchPressureTally;
  /** Outcomes in neither cohort — no usable launch vitals recorded (pre-vitals rows, vitals-less dialects, batch members, never-launched jobs). */
  unrecorded: number;
}

interface PressureCell {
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
  exitKnown: number;
  exitNonzero: number;
  freeKnown: number;
  swapKnown: number;
  swapOver: number;
  repos: Set<string>;
  lanes: Set<string>;
}

const newCell = (): PressureCell => ({
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0, exitKnown: 0, exitNonzero: 0,
  freeKnown: 0, swapKnown: 0, swapOver: 0,
  repos: new Set(), lanes: new Set(),
});

const tally = (cohort: LaunchPressureCohortName, c: PressureCell): LaunchPressureTally => ({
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
  exit_known: c.exitKnown,
  exit_nonzero: c.exitNonzero,
  free_known: c.freeKnown,
  swap_known: c.swapKnown,
  swap_over: c.swapOver,
  repos_known: c.repos.size,
  lanes_known: c.lanes.size,
});

/**
 * Pure: split an outcome set into the pressured and unpressured
 * cohorts by the standing launch row's recorded host vitals. An
 * outcome joins `pressured` when a recorded severe leg exists —
 * free memory below MEMORY_GUARD.lowFreePct or swap above
 * MEMORY_GUARD.swapBackstopGb, the same lines
 * memoryAllowsRaise enforces — `unpressured` when at least one vital
 * recorded and no severe leg did, and neither when both readings
 * stayed unrecorded. Every rate and mean carries its own recorded
 * denominator and stays null when that denominator is zero — unknown
 * never becomes zero.
 */
export function foldLaunchPressureOutcomes(outcomes: readonly RouterOutcome[]): LaunchPressureOutcomes {
  const pressured = newCell();
  const unpressured = newCell();
  let unrecorded = 0;
  for (const o of outcomes) {
    const free = o.launch_mem_free_pct;
    const swap = o.launch_swap_gb;
    if (free === null && swap === null) {
      unrecorded += 1;
      continue;
    }
    const severe = (free !== null && free < MEMORY_GUARD.lowFreePct)
      || (swap !== null && swap > MEMORY_GUARD.swapBackstopGb);
    const cell = severe ? pressured : unpressured;
    cell.jobs += 1;
    if (o.repo !== null) cell.repos.add(o.repo);
    if (o.lane !== null) cell.lanes.add(o.lane);
    if (free !== null) cell.freeKnown += 1;
    if (swap !== null) {
      cell.swapKnown += 1;
      if (swap > MEMORY_GUARD.swapBackstopGb) cell.swapOver += 1;
    }
    if (o.merged !== null) {
      cell.resolved += 1;
      if (o.merged) {
        if (o.reverted === true) cell.reverted += 1;
        else cell.held += 1;
      }
    }
    if (o.ci_first_pass !== null) { cell.ciKnown += 1; if (o.ci_first_pass) cell.ciPass += 1; }
    if (o.cost_usd !== null) { cell.costKnown += 1; cell.costSum += o.cost_usd; }
    if (o.wall_s !== null) { cell.wallKnown += 1; cell.wallSum += o.wall_s; }
    if (o.empty !== null) { cell.emptyKnown += 1; if (o.empty) cell.empty += 1; }
    if (o.exit_code !== null) { cell.exitKnown += 1; if (o.exit_code !== 0) cell.exitNonzero += 1; }
  }
  return { pressured: tally('pressured', pressured), unpressured: tally('unpressured', unpressured), unrecorded };
}

// ---------------------------------------------------------------------------
// Signal bars — the recorded-evidence thresholds the cohort contrast must cross
// ---------------------------------------------------------------------------

export interface LaunchPressureSignals {
  /** The pressured cohort's held-merge rate trails the unpressured cohort's by the recorded gap, both denominators deep enough to compare. */
  merge_gap: boolean;
  /** Recorded finish verdicts show the pressured cohort's no-diff share leading the unpressured cohort's by the recorded gap at the recorded floors. */
  empty_gap: boolean;
}

/** Pure: which adverse signals the cohort tallies cross. */
export function launchPressureSignals(cohorts: LaunchPressureOutcomes): LaunchPressureSignals {
  const { pressured, unpressured } = cohorts;
  return {
    merge_gap: pressured.resolved >= LAUNCH_PRESSURE_MIN_RESOLVED
      && unpressured.resolved >= LAUNCH_PRESSURE_MIN_RESOLVED
      && pressured.merge_rate !== null && unpressured.merge_rate !== null
      && unpressured.merge_rate - pressured.merge_rate >= LAUNCH_PRESSURE_MERGE_GAP,
    empty_gap: pressured.empty_known >= LAUNCH_PRESSURE_MIN_EMPTY_KNOWN
      && unpressured.empty_known >= LAUNCH_PRESSURE_MIN_EMPTY_KNOWN
      && pressured.empty_rate !== null && unpressured.empty_rate !== null
      && pressured.empty >= LAUNCH_PRESSURE_MIN_EMPTY
      && pressured.empty_rate - unpressured.empty_rate >= LAUNCH_PRESSURE_EMPTY_GAP,
  };
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the pressured cohort\'s recorded verdicts recovered on their own (a since-repaired host fault, a since-retuned memory guard, a since-fixed lane that was absorbing the pressure), the adverse rows trace to a one-off incident the fleet already absorbed, the contrast is composition noise the bars should have refused (a devin-heavy pressured cohort whose cloud executors never felt the host reading, a since-changed lane mix), the cause is owner-side host state this repo does not own (hardware, OS memory policy, other tenants of the machine), or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. contrib/mac/dispatchd.py\'s mem() reads the dispatching Mac\'s memory_pressure free percentage and vm.swapusage figure once per tick, and the claim loop stamps both on every `launch` receipt it writes after a successful spawn — `launch_mem_free_pct`/`launch_swap_gb` on the outcome are the newest launch row\'s bounded readings (free inside [0,100], swap non-negative; a launch whose readings came back unmeasured clears an earlier launch\'s figures). The severe legs are the same lines src/core/resources/lane-autopilot.ts\'s MEMORY_GUARD/memoryAllowsRaise enforces: free below lowFreePct or swap above swapBackstopGb. `merged`/`reverted`/`ci_first_pass`/`empty`/`exit_code`/`cost_usd`/`wall_s` are the standing verdicts and finish measures the same fold records for every other consumer.';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job carrying `launch_mem_free_pct`/`launch_swap_gb`; split the records into pressured (a recorded free reading below the MEMORY_GUARD low line or a recorded swap reading above the backstop), unpressured (recorded vitals, no severe leg) and unrecorded (both null), then tally jobs, resolved (merged non-null), held (merged true, reverted not true), reverted (merged true, reverted true), the recorded empty and exit_code verdicts and the CI/cost/wall measures per cohort — every rate over its own recorded denominator, unknown staying unknown.';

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
function talliesText(cell: LaunchPressureTally): string {
  const parts = [
    `jobs=${cell.jobs}`,
    `repos=${cell.repos_known}`,
    `lanes=${cell.lanes_known}`,
    `free_known=${cell.free_known}`,
    `swap_known=${cell.swap_known}`,
    cell.swap_over > 0 ? `swap_over_backstop=${cell.swap_over}` : null,
    `resolved=${cell.resolved}`,
    `held=${cell.held}`,
    `reverted=${cell.reverted}`,
    rateText(cell.merge_rate, cell.resolved, 'merge_rate'),
    rateText(cell.ci_first_pass_rate, cell.ci_first_pass_known, 'ci_first_pass'),
    cell.cost_usd_mean === null ? 'cost_usd=unknown' : `cost_usd=${round(cell.cost_usd_mean)}(${cell.cost_known} known)`,
    cell.wall_s_mean === null ? 'wall_s=unknown' : `wall_s=${round(cell.wall_s_mean)}(${cell.wall_known} known)`,
    rateText(cell.empty_rate, cell.empty_known, 'empty'),
    `exit_nonzero=${cell.exit_nonzero}(${cell.exit_known} known)`,
  ].filter((p): p is string => p !== null);
  return `${cell.cohort}: ${parts.join(' ')}`;
}

function mergeGapPrompt(cohorts: LaunchPressureOutcomes, read: RouterOutcomeRead, partial: boolean): string {
  const { pressured, unpressured } = cohorts;
  const gap = (unpressured.merge_rate ?? 0) - (pressured.merge_rate ?? 0);
  const lead = `Jobs dispatched while the host's recorded memory posture met a severe line keep trailing jobs dispatched into headroom on held merges — the pressured cohort's merge_rate=${pressured.merge_rate}(${pressured.resolved} resolved) sits ${round(gap)} below the unpressured cohort's merge_rate=${unpressured.merge_rate}(${unpressured.resolved} resolved) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The gap is evidence, not the defect — the cohorts are tick-level and cluster in time (every launch one tick shares that tick's mem() sample, so period effects like a CI-flaky stretch or a merge storm confound the contrast), the vitals describe the dispatching host rather than every executor (the devin lane's cloud sessions and the node pool never felt the reading — check the recorded lane mix before attributing), and the severe legs are the fleet's own MEMORY_GUARD lines — so what is in scope is whether the recorded contrast has a machinery cause: admission control that keeps dispatching into recorded pressure (loadgate, lane holds, the work market's resource posture), launch-time host readings that are stale by the time the work finishes, or pressure-correlated failure modes (timeouts, empty finishes, flaky CI under load) the finish rows already record. Check whether the gap clusters on particular lanes, repos or pressure legs before changing anything; the dispatch machinery itself is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies — ${talliesText(pressured)}; ${talliesText(unpressured)}. ${cohorts.unrecorded} outcome(s) recorded no usable launch vitals and joined neither cohort.${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function emptyGapPrompt(cohorts: LaunchPressureOutcomes, read: RouterOutcomeRead, partial: boolean): string {
  const { pressured, unpressured } = cohorts;
  const gap = (pressured.empty_rate ?? 0) - (unpressured.empty_rate ?? 0);
  const lead = `Jobs dispatched under recorded host memory pressure keep finishing with no diff at a materially higher rate — the pressured cohort's empty_rate=${pressured.empty_rate}(${pressured.empty} of ${pressured.empty_known} known finish verdicts) leads the unpressured cohort's empty_rate=${unpressured.empty_rate}(${unpressured.empty_known} known) by ${round(gap)} inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The empty finishes are evidence, not the defect — runs that consumed dispatch slots under pressure and produced nothing publishable — so what is in scope is why pressure-correlated launches keep yielding no diff: workers starved past their wall budget (check the recorded wall_s and exit_nonzero mixes against the unpressured cohort), precheck or empty-gate verdicts that fire differently under load, or prompts whose scope needs the headroom a pressured host cannot give. The cohorts cluster in time and the vitals describe the dispatching host, so check whether the gap concentrates on particular lanes (host-executed lanes feel the reading; devin's cloud sessions do not) before changing anything; the dispatch machinery itself is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies — ${talliesText(pressured)}; ${talliesText(unpressured)}. ${cohorts.unrecorded} outcome(s) recorded no usable launch vitals and joined neither cohort.${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function mergeGapItem(cohorts: LaunchPressureOutcomes, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const title = 'Jobs launched under host memory pressure trail headroom launches on held merges';
  const id = `launch-pressure-merge-gap-${sha('launch-pressure:merge-gap')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: mergeGapPrompt(cohorts, read, partial),
    area: 'launch-pressure-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function emptyGapItem(cohorts: LaunchPressureOutcomes, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const title = 'Jobs launched under host memory pressure keep finishing with no diff';
  const id = `launch-pressure-empty-gap-${sha('launch-pressure:empty-gap')}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: emptyGapPrompt(cohorts, read, partial),
    area: 'launch-pressure-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface LaunchPressureBacklogOptions {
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
  /** Most items one call emits (default LAUNCH_PRESSURE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for the launch-posture contrast the outcome fold now
 * carries — a pressured-vs-unpressured held-merge gap or a no-diff
 * finish gap above the recorded bars. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function launchPressureBacklogItems(opts: LaunchPressureBacklogOptions): Promise<CloudBacklogItem[]> {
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
    const cohorts = foldLaunchPressureOutcomes(read.outcomes);
    const signals = launchPressureSignals(cohorts);
    if (!signals.merge_gap && !signals.empty_gap) return [];
    // A truncated tail or degraded side ledger can only hide rows — the
    // counts are recorded floors, so prompts say so.
    const partial = read.truncated
      || read.spend_state !== 'read' || read.market_state !== 'read'
      || read.empty_tag_state !== 'read' || read.merge_events_state !== 'read'
      || read.revert_ledger_state !== 'read' || read.reward_state !== 'read'
      || read.launch_cost_state !== 'read' || read.cross_review_state !== 'read'
      || read.review_signal_state !== 'read';
    const limit = Math.max(1, Math.min(opts.limit ?? LAUNCH_PRESSURE_BACKLOG_MAX_ITEMS, LAUNCH_PRESSURE_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    if (signals.merge_gap) items.push(mergeGapItem(cohorts, repo, read, partial));
    if (signals.empty_gap) items.push(emptyGapItem(cohorts, repo, read, partial));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
