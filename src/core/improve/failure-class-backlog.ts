/**
 * Recorded failure-class outcomes → self-improvement backlog items.
 *
 * Every finish row dispatchd writes carries the run's recorded failure
 * evidence — `failure_class` (the devin lane's devin_failure labels:
 * authentication, quota, failed_with_work, failed_diff_unknown,
 * failed_empty_unknown), `failure_reason` (launch_precheck's
 * classify_empty_failure labels every lane shares: launch_timeout,
 * provider_<pool_error>, sandbox_denied, tool_missing,
 * agent_exit_nonzero, exit_status_missing) and `pool_error` (the
 * slot-throttle detector's closed CLS classes: credits_exhausted,
 * usage_limit, model_capacity, rate_limit) — and a `launch_failed`
 * row whose `action` is `give_up` supplies the same kind of evidence
 * from the launch side (launch_precheck's launch_timeout /
 * launch_interrupted / launch_script_error / local_backend_unavailable
 * / authentication / resource_exhausted / provider_unavailable
 * vocabulary). The outcome fold resolves them in that precedence
 * order into `o.failure_class`
 * (src/core/router/outcomes.ts): the newest row carrying a bounded
 * identifier label wins, and the label is sticky — it stays recorded
 * after a later attempt succeeds.
 *
 * foldFailureClassOutcomes
 * (src/core/router/failure-class-outcomes.ts) rolls those records
 * into one tally per recorded class — jobs, resolved merge verdicts,
 * held merges, reverts and the realized merge/CI/cost/wall/empty
 * rates — but until now the rollup only ever reached `phm router
 * outcomes`' printed `failure_classes` cells: which recorded failure
 * causes are transient (a job that failed under the class recovered
 * to a held merge, so the class's merge_rate reads its recovery
 * rate) and which are terminal (the class's jobs keep resolving to
 * closed-unmerged or reverted merges, or keep finishing empty) stayed
 * a report someone had to run and read. The sibling feeds fold the
 * label into their own item shapes — session-outcome-backlog counts
 * it inside outcome words, task-churn-backlog quotes it as attempt
 * context, launch-retry-backlog owns the launch_failed receipts
 * themselves, and learn propose clusters failures into learning
 * proposals — but none tallies each recorded class against realized
 * outcomes fleet-wide. failureClassBacklogItems carries each
 * adversely resolving class cohort into discoverBacklog, so `phm
 * improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources beside it.
 *
 * A class cell emits when its cohort is recurring AND its realized
 * outcomes are measurably worse than the same repository's
 * no-recorded-failure cohort:
 *  - merge_gap: the cell's held-merge rate trails the clean cohort's
 *    by FAILURE_CLASS_MERGE_GAP or more, both resolved denominators
 *    at FAILURE_CLASS_MIN_RESOLVED — the same comparative bar
 *    merge-queue-block-backlog applies to blocked-vs-unblocked.
 *  - revert_share: at least two standing reverts cover at least a
 *    third of at least FAILURE_CLASS_MIN_RESOLVED resolved verdicts —
 *    merges the class's cohort produced that the fleet later undid.
 *  - empty_share: at least three recorded empty finishes cover at
 *    least half of at least FAILURE_CLASS_MIN_EMPTY_KNOWN finish
 *    verdicts — the class's attempts keep producing no publishable
 *    diff even where some eventually merge, the waste merge_rate
 *    alone cannot see.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tails to jobs.jsonl and every joined ledger; nothing is written
 *    and no network is touched. A missing, unreadable or oversized
 *    jobs ledger — or any state but 'read' — yields no items;
 *    truncated tails are stated as lower bounds in the prompt.
 *  - Repo attribution is the outcome's recorded target repo, matched
 *    under the fleet repo-name rule: an `owner/repo` recording
 *    attributes exactly (case-insensitive), a bare fleet name
 *    (`phantom`, `lexicon`) attributes to the fleet-owned target of
 *    the same last segment — dispatchd's own repo-cell vocabulary.
 *    Outcomes with no recorded repo join no cell and no baseline —
 *    unknown stays unattributed, never guessed onto a repository.
 *  - The class is the recorded label only, verbatim from the bounded
 *    identifier shape the fold accepts. An outcome joins a cell when
 *    `failure_class` is non-null; the untallied remainder is the
 *    no-recorded-failure cohort the baseline folds — clean runs,
 *    healthy no-ops, or failure evidence that aged out of the tail —
 *    never guessed onto a cause. Because the label is sticky, a job
 *    that failed under a class and later recovered still tallies, so
 *    merge_rate is the class cohort's realized yield — correlation,
 *    never a causal claim that the class produced the outcome.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null on a
 *    zero denominator — never zero-filled. The baseline cohort is
 *    the same repository's outcomes whose standing `failure_class`
 *    stayed null — same evidence channel, only the recorded cause
 *    differs.
 *  - Dedup is downstream: the item id hashes the (repo, class)
 *    identity — never the counts or rates — so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  foldFailureClassOutcomes,
  type FailureClassOutcomeTally,
} from '../router/failure-class-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeEvidenceRow,
  type RouterOutcomeRead,
} from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the producer's failure vocabulary is a few dozen bounded labels. */
export const FAILURE_CLASS_BACKLOG_MAX_ITEMS = 8;
const FAILURE_CLASS_BACKLOG_ITEM_HARD_MAX = 16;
/** Outcomes a class cell needs before its cohort counts as recurring. */
export const FAILURE_CLASS_MIN_JOBS = 4;
/** Resolved merge verdicts a cell or the baseline needs before rates mean anything. */
export const FAILURE_CLASS_MIN_RESOLVED = 6;
/** Held-merge-rate deficit against the no-failure cohort that counts as adverse. */
export const FAILURE_CLASS_MERGE_GAP = 0.25;
/** Reverts a cell needs before the share signal can fire at all. */
const FAILURE_CLASS_MIN_REVERTS = 2;
/** Finish verdicts a cell needs before the empty-share signal can fire at all. */
export const FAILURE_CLASS_MIN_EMPTY_KNOWN = 4;
/** Recorded empty finishes a cell needs before the share signal can fire at all. */
const FAILURE_CLASS_MIN_EMPTY = 3;
/** The fleet owner bare repo names belong to — dispatchd's repo-cell vocabulary is this install's. */
const FLEET_OWNER = 'ashlrai';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded class labels are bounded identifiers; scrub and cap defensively before display. */
const MAX_CLASS_CHARS = 64;

/** Options for failureClassBacklogItems — every field optional except repo; tests inject dirs and the authority join. */
export interface FailureClassItemsOptions {
  /** Repository the discovered work targets; items emit for the outcomes whose recorded repo matches it. */
  repo: string;
  /** Ashlr state home override (tests); defaults to os.homedir(). */
  homeDir?: string;
  /** Runs directory override (tests); defaults to $ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Ashlar dir override forwarded to readRouterOutcomes (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
  /** Minimum cohort jobs per class cell (default FAILURE_CLASS_MIN_JOBS). */
  minJobs?: number;
  /** Minimum resolved verdicts per cell and the baseline (default FAILURE_CLASS_MIN_RESOLVED). */
  minResolved?: number;
  /** Held-merge-rate gap against the no-failure cohort (default FAILURE_CLASS_MERGE_GAP). */
  mergeGap?: number;
  /** Most items one call emits (default FAILURE_CLASS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Whether an outcome's recorded repo cell attributes to the backlog
 * target. An `owner/repo` recording matches the target exactly
 * (case-insensitive); a bare fleet name — dispatchd's own repo-cell
 * vocabulary, which only ever names this install's repositories —
 * matches the fleet-owned target of the same last segment.
 */
function repoMatches(recorded: string | null, target: string): boolean {
  if (recorded === null) return false;
  const r = recorded.trim().toLowerCase();
  const t = target.trim().toLowerCase();
  if (r === '' || t === '') return false;
  if (r.includes('/')) return r === t;
  return r === fleetRepoName(t) && (t === r || t === `${FLEET_OWNER}/${r}`);
}

function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const rate = (v: number | null): string => (v === null ? 'unknown' : v.toFixed(3));

/** The no-recorded-failure cohort's realized merge tallies — the comparison baseline. */
export interface FailureClassBaseline {
  /** Outcomes whose standing failure_class stayed null (no recognized failure label in the retained window). */
  jobs: number;
  /** Of those, outcomes whose standing merge verdict is recorded. */
  resolved: number;
  /** Of those, held merges (`merged === true`, `reverted !== true`). */
  held: number;
  /** Of those, merges recorded as reverted. */
  reverted: number;
  /** held / resolved; null when no verdict was recorded. */
  merge_rate: number | null;
}

/**
 * Pure: tally the no-recorded-failure cohort — outcomes whose
 * standing `failure_class` is null. Same evidence channel as the
 * class cells, only the recorded cause differs: these are the jobs
 * whose retained window carried no recognized failure label — clean
 * runs, healthy no-ops, or failure evidence that aged out.
 */
export function foldFailureClassBaseline(outcomes: readonly RouterOutcome[]): FailureClassBaseline {
  let jobs = 0;
  let resolved = 0;
  let held = 0;
  let reverted = 0;
  for (const o of outcomes) {
    if (o.failure_class !== null) continue;
    jobs += 1;
    if (o.merged === null) continue;
    resolved += 1;
    if (o.merged) {
      if (o.reverted === true) reverted += 1;
      else held += 1;
    }
  }
  return { jobs, resolved, held, reverted, merge_rate: resolved === 0 ? null : round6(held / resolved) };
}

/** Which adverse signals a class cell crossed against the baseline; denominators must be deep enough. */
export interface FailureClassSignals {
  /** The cell's held-merge rate trails the no-failure cohort's by the recorded gap. */
  merge_gap: boolean;
  /** Standing reverts cover at least a third of the cell's resolved verdicts. */
  revert_share: boolean;
  /** Recorded empty finishes cover at least half of the cell's known finish verdicts. */
  empty_share: boolean;
}

/** Pure: which adverse signals the cell tallies cross. */
export function failureClassSignals(
  cell: FailureClassOutcomeTally,
  baseline: FailureClassBaseline,
  minResolved: number,
  mergeGap: number,
): FailureClassSignals {
  return {
    merge_gap: cell.resolved >= minResolved
      && baseline.resolved >= minResolved
      && cell.merge_rate !== null && baseline.merge_rate !== null
      && baseline.merge_rate - cell.merge_rate >= mergeGap,
    revert_share: cell.resolved >= minResolved
      && cell.reverted >= FAILURE_CLASS_MIN_REVERTS
      && cell.reverted * 3 >= cell.resolved,
    empty_share: cell.empty_known >= FAILURE_CLASS_MIN_EMPTY_KNOWN
      && cell.empty >= FAILURE_CLASS_MIN_EMPTY
      && cell.empty * 2 >= cell.empty_known,
  };
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE =
  'If the window has rolled forward, the class cohort\'s recorded verdicts recovered on their own (a since-fixed provider outage, credential rotation, launcher repair or agent-side fix the fleet already absorbed), the adverse rows trace to a one-off incident, the cause is owner-side state this repo does not own (provider quotas, account credentials, host capacity, pinned contrib/mac machinery), or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/**
 * What each recorded failure class points the session at first. The
 * vocabulary is the producers' closed label tables — devin_failure's
 * devin-lane verdicts, classify_empty_failure's finish-side labels,
 * the CLS pool-error classes and launch_precheck's launch-side
 * give_up reasons — grouped by the machinery each names; an
 * unrecognized bounded label falls back to the recorded-evidence
 * pointer.
 */
const CLASS_GUIDANCE: Record<string, string> = {
  authentication:
    'The recorded cause is an authentication verdict — a 401/403, invalid key, expired grant or refresh failure on either the finish or launch side. Check the seat or pool whose runs carried the class for credential state (the fleet\'s auth-backoff holds and quota reads already journal provider auth walls), whether the class clusters on one lane or provider, and whether the fix is credential custody this repo cannot perform — auth stays owner-side, so the in-scope work is detection, attribution and failover, never the secret itself.',
  provider_authentication:
    'The recorded cause is a provider-side authentication verdict inside a finished run — the agent\'s own 401/invalid_grant/refresh_token_reused evidence, not the launcher\'s. Check which lane and provider the class clusters on, whether the fleet\'s usage/quota scanners already hold that lane, and whether the work belongs in credential custody (owner-side) or in routing that keeps sending jobs to a walled provider.',
  quota:
    'The recorded cause is the devin lane\'s quota verdict — the run\'s tail matched the lane\'s quota-exhausted pattern. Check the devin seat\'s quota windows and the market\'s quota reads (work-market.jsonl posture/quota fields, `phm fleet unfed`), whether the class is one window\'s wall that already reset, and whether routing kept feeding the lane through the exhaustion — the quota-window banding and lane holds are the machinery that should have absorbed it.',
  provider_usage_limit:
    'The recorded cause is a provider usage-limit verdict — the run hit a plan or quota ceiling. Check which provider and seat the class clusters on, its quota-window state and reset horizon, and whether the market\'s per-lane quota reads saw the wall before the jobs did; a recurring class here is capacity evidence, and the fix is seat coverage or scheduling, never the limit itself.',
  provider_credits_exhausted:
    'The recorded cause is a credits-exhausted verdict — the pool\'s paid or credit balance is spent. Check which seat the class clusters on and whether metered capacity was ever eligible for the work (cost_class gates should have kept it off); recurring credits walls are a spend-policy question for the owner, so the in-scope work is attribution and routing hygiene.',
  usage_limit:
    'The recorded cause is the slot-throttle detector\'s usage_limit class — a finished run\'s error tail matched the weekly/usage-limit pattern. Check which lane and provider the class clusters on, the quota-window evidence in work-market.jsonl, and whether the fleet\'s autobackoff holds reacted; recurring usage-limit walls are capacity evidence for seat coverage or scheduling.',
  credits_exhausted:
    'The recorded cause is the slot-throttle detector\'s credits_exhausted class — a finished run\'s error tail matched the out-of-credits pattern. Check which lane and provider the class clusters on and whether metered capacity was eligible for the work at all; recurring credit walls are a spend-policy question for the owner — the in-scope work is attribution and routing hygiene.',
  rate_limit:
    'The recorded cause is the slot-throttle detector\'s rate_limit class — a finished run\'s error tail matched the rate-limit pattern. Check which lane and provider the class clusters on, whether the fleet\'s backoff and session-failover advisories saw the same walls, and whether concurrency or retry cadence is driving the throttling; recurring rate limits are capacity-shaping evidence.',
  provider_rate_limit:
    'The recorded cause is a provider rate-limit verdict inside a finished run. Check which lane and provider the class clusters on, the fleet\'s backoff holds and session-failover advisories for the same walls, and whether launch cadence or parallelism is driving the throttling; recurring rate limits are capacity-shaping evidence.',
  model_capacity:
    'The recorded cause is the slot-throttle detector\'s model_capacity class — a finished run\'s error tail matched the at-capacity/overloaded pattern. Check which model and lane the class clusters on and whether alternate seats or tiers could absorb the work; a recurring capacity wall is routing evidence, not a defect in the work itself.',
  provider_model_capacity:
    'The recorded cause is a provider model-capacity verdict — the model was at capacity or overloaded. Check which model and lane the class clusters on and whether the catalog\'s alternate seats or tiers could absorb the work; recurring capacity walls are routing evidence.',
  provider_unavailable:
    'The recorded cause is a launch-side provider_unavailable verdict — the launcher saw 429/502/503/504, rate-limit, quota, overload or connection-reset evidence and exhausted its bounded retries. Check which provider and lane the class clusters on, whether the fleet\'s autobackoff holds reacted, and whether the wall was transient (already recovered — merge_gap staying silent is the tell) or standing.',
  provider_error:
    'The recorded cause is the finish-side pool-error fallback — a pool_error label the classifier did not map to a named provider verdict. Check which lane and pool_error spelling the class carries (the raw CLS vocabulary is credits_exhausted/usage_limit/model_capacity/rate_limit) and whether a classifier gap is flattening distinct causes into one label.',
  launch_timeout:
    'The recorded cause is a launch or run timeout — the launcher or agent exceeded its bound (exit 124 on either side). Check which lane the class clusters on, the lane\'s recorded wall times and phase times (router outcomes\' wall_s_mean and the phase-times tallies), host memory/disk posture at launch (launch-posture outcomes, the memory and disk feeds), and whether timeouts cluster on one provider\'s slow tail or on host pressure.',
  launch_interrupted:
    'The recorded cause is a launch_interrupted verdict — the launcher produced no output and no worktree, dying before it started. Check the dispatch machinery itself: dispatchd\'s launch path, the launcher\'s early exits, host pressure at claim time, and whether the class clusters on one lane or one host.',
  launch_script_error:
    'The recorded cause is a launch_script_error verdict — the launcher exited with output the classifier could not map to a named cause. Check the recorded launch tails for the recurring shape (the label is the producer\'s catch-all, so the row context is the evidence), and whether a new failure signature needs a classifier entry in contrib/mac/launch_precheck.py — pinned ops code, so the in-scope work is the diagnosis and the report, not a live edit.',
  local_backend_unavailable:
    'The recorded cause is a local_backend_unavailable verdict — the bound local model backend refused connections (127.0.0.1:8123 family). Check the local runtime\'s health evidence — the node/bridge state journals and the fleet\'s local-lane reads — and whether the class is one backend outage the fleet already absorbed or a standing local-runtime defect.',
  resource_exhausted:
    'The recorded cause is a resource_exhausted verdict — fork/memory/disk pressure killed the launch (cannot fork, cannot allocate memory, no space left). Check the host-pressure evidence the fleet already journals — swapout-rate samples, disk-maint readings, launch-posture outcomes — and whether the class clusters on one host or one pressure window.',
  agent_exit_nonzero:
    'The recorded cause is agent_exit_nonzero — the agent exited nonzero on a finish the classifier could not label more precisely. Check which lane and task family the class clusters on, the jobs\' recorded exit codes and log tails (the outcome fold keeps exit_code beside the class), and whether the exits share one prompt shape, tool failure or provider error the classifier flattened.',
  exit_status_missing:
    'The recorded cause is exit_status_missing — a finish recorded an empty/error verdict with no usable exit status. Check whether launch.sh\'s rcw capture or dispatchd\'s finish write is dropping the status on a dialect or race; a standing capture gap here degrades every exit-code consumer, so the fix is in the recorder, not the jobs.',
  sandbox_denied:
    'The recorded cause is sandbox_denied — the run hit EPERM/EACCES or an operation-not-permitted verdict. Check which lane and job family the class clusters on and whether the sandbox profile is narrower than the work needs (a profile change is Security GATES territory — report the evidence, never edit the profile); recurring denials on one job kind are a capability-fit signal.',
  tool_missing:
    'The recorded cause is tool_missing — the run\'s environment lacked a command (command not found, spawn ENOENT). Check which lane and repo the class clusters on and whether the lane\'s toolchain image or PATH is missing a dependency the job family needs; recurring tool gaps are environment evidence.',
  failed_with_work:
    'The recorded cause is the devin lane\'s failed_with_work verdict — a nonzero exit with a measurable diff present, so work existed but the run still failed. Check the devin lane\'s finish evidence and exit codes, whether the diffs were publishable (a failed_with_work finish may still hold a salvageable tree), and whether the class clusters on one devin model or task family.',
  failed_diff_unknown:
    'The recorded cause is the devin lane\'s failed_diff_unknown verdict — a nonzero exit where the diff state could not be measured. Check the devin lane\'s worktree/diff measurement path and whether the ambiguity is a capture gap (the diff metrics reader failing) rather than real unknown work.',
  failed_empty_unknown:
    'The recorded cause is the devin lane\'s failed_empty_unknown verdict — a nonzero exit on an empty finish whose tail matched no auth or quota pattern. Check the devin lane\'s finish tails for the recurring unclassified shape; this is the devin classifier\'s residual bucket, so recurring mass here is a classification-coverage gap worth naming.',
};

const GENERIC_GUIDANCE =
  'The recorded class is a bounded producer label outside the named guidance table — the finish row\'s failure_class/failure_reason/pool_error precedence or a launch_failed give_up reason. Inspect the class cohort\'s jobs.jsonl rows for the recorded lane, exit_code, empty verdict and surrounding receipts before changing anything; the label is the fleet\'s recorded cause, and the row context is the evidence.';

const EVIDENCE =
  'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. The fold resolves `failure_class` in the producers\' precedence — the finish row\'s failure_class (devin lane only), then failure_reason (classify_empty_failure\'s every-lane labels), then pool_error (the CLS slot-throttle classes), and a launch_failed row whose action is give_up contributes its fixed reason — keeping the newest recognized bounded label, sticky across later attempts. foldFailureClassOutcomes (src/core/router/failure-class-outcomes.ts) tallies each distinct recorded class against the realized merge, CI-first-pass, cost, wall and empty verdicts of the jobs carrying it, and this feed\'s baseline is the same repository\'s outcomes whose standing failure_class stayed null. `phm router outcomes --json` prints the same failure_class field per job and its failure_classes block; the class describes the job\'s newest recorded failure cause — correlation with realized outcomes, never a causal claim.';

const REPRO =
  'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job carrying the `failure_class` field — the standing recorded failure classification — and the failure_classes block tallies the same per-class cells this feed scores; split the records by the job\'s recorded repo, tally each class cohort\'s jobs/resolved/held/reverted/empty against the failure_class-null cohort\'s, and every rate stays over its own recorded denominator, unknown staying unknown.';

/** Ledger health worth naming in a prompt: a degraded side ledger means the quoted tallies are recorded floors. */
function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.truncated) parts.push('the jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older outcomes may exist beyond the retained window');
  // merge_rate and the revert_share signal both stand on the merge-verdict
  // joins: a degraded merge-events or reward ledger thins resolved coverage.
  if (read.merge_events_state !== 'read') {
    parts.push(`the merge-events ledger is ${read.merge_events_state}, so merge-verdict tallies are unrecorded`);
  } else if (read.merge_events_truncated) {
    parts.push('the merge-events read is a bounded newest-bytes tail, so merge-verdict joins cover only the newest queue records');
  }
  if (read.reward_state !== 'read') {
    parts.push(`the reward-signal ledger is ${read.reward_state}, so reward-joined merge/cost evidence is unrecorded`);
  } else if (read.reward_truncated) {
    parts.push('the reward-signal read is a bounded newest-bytes tail, so reward-joined merge evidence covers only the newest rows');
  }
  // The reverted tallies both signals quote depend on the revert joins:
  // a degraded ledger lets reverted merges read as held or unresolved.
  if (read.revert_ledger_state !== 'read') {
    parts.push(`the revert-outcomes ledger is ${read.revert_ledger_state}, so scan-detected reverts are unjoined — a reverted merge can read as held`);
  }
  if (read.authority_state === 'broken') {
    parts.push('the authority ledger chain is broken, so revert joins cover only the verified prefix — post-break reverts stay invisible');
  } else if (read.authority_state !== 'read' && read.authority_state !== 'skipped') {
    parts.push(`the authority ledger is ${read.authority_state}, so authority-recorded reverts are unjoined`);
  }
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}

function cellPrompt(
  cell: FailureClassOutcomeTally,
  baseline: FailureClassBaseline,
  signals: FailureClassSignals,
  repo: string,
  read: RouterOutcomeRead,
  minJobs: number,
  minResolved: number,
  mergeGap: number,
): string {
  const cls = fieldText(cell.failure_class, MAX_CLASS_CHARS);
  const repoName = fieldText(repo, 120);
  const hit = [
    ...(signals.merge_gap ? ['merge_gap'] : []),
    ...(signals.revert_share ? ['revert_share'] : []),
    ...(signals.empty_share ? ['empty_share'] : []),
  ];
  const lines: string[] = [];
  if (signals.merge_gap) {
    const gap = (baseline.merge_rate ?? 0) - (cell.merge_rate ?? 0);
    lines.push(
      `merge_gap: jobs whose standing recorded failure cause is '${cls}' resolved ${cell.resolved} merge verdicts at a ${rate(cell.merge_rate)} held-merge rate — ${gap.toFixed(3)} below the ${rate(baseline.merge_rate)} the same repository's no-recorded-failure cohort realized over ${baseline.resolved} resolved verdicts.`,
    );
  }
  if (signals.revert_share) {
    lines.push(
      `revert_share: ${cell.reverted} of the cohort's ${cell.resolved} resolved merges were recorded as reverted — at least a third of the resolved verdicts the fleet later undid.`,
    );
  }
  if (signals.empty_share) {
    lines.push(
      `empty_share: ${cell.empty} of the cohort's ${cell.empty_known} recorded finish verdicts produced no publishable diff — at least half, the attempts under this cause keep finishing empty even where some eventually merge.`,
    );
  }
  const context = `The cohort: ${cell.jobs} outcome(s) whose standing recorded failure_class is '${cls}' (the label is sticky — a job that failed under the class and later recovered still tallies); ${cell.resolved} resolved a merge verdict (${cell.held} held, ${cell.reverted} reverted), ${cell.ci_first_pass_known} recorded a CI first-pass verdict (${rate(cell.ci_first_pass_rate)}), ${cell.cost_known} recorded a cost figure (mean ${rate(cell.cost_usd_mean)} USD), ${cell.wall_known} recorded a wall time (mean ${rate(cell.wall_s_mean)} s), ${cell.empty_known} recorded an empty-diff verdict (${cell.empty} empty, rate ${rate(cell.empty_rate)}).`;
  const baselineLine = `Baseline — no recorded failure_class, same repository: ${baseline.jobs} outcome(s), ${baseline.resolved} resolved (${baseline.held} held, ${baseline.reverted} reverted), merge_rate ${rate(baseline.merge_rate)}.`;
  return [
    `Phantom's jobs ledger keeps recording '${cls}' as the standing failure cause on ${repoName} work whose realized outcomes are measurably worse than jobs that recorded no failure cause (${hit.join(' and ')}) — the self-improvement work this backlog exists for.`,
    '',
    ...lines,
    '',
    context,
    '',
    baselineLine,
    '',
    `Bars: a cell emits at ${minJobs}+ cohort jobs and a signal needs ${minResolved}+ resolved verdicts on both sides for merge_gap (>= ${mergeGap} held-merge-rate deficit), >= ${minResolved} resolved with >= ${FAILURE_CLASS_MIN_REVERTS} reverts covering >= a third for revert_share, and >= ${FAILURE_CLASS_MIN_EMPTY_KNOWN} known finish verdicts with >= ${FAILURE_CLASS_MIN_EMPTY} empty at >= half for empty_share. ${CLASS_GUIDANCE[cls] ?? GENERIC_GUIDANCE}`,
    '',
    EVIDENCE,
    '',
    REPRO,
    '',
    `The tallies are evidence, not the defect — the failure-class cohort and the clean cohort differ in composition by construction (the class selects jobs that recorded a failure at some point; transient causes recover through retry while terminal ones do not, which is exactly the contrast merge_rate measures), so what is in scope is whether the recorded contrast has a machinery cause this repository owns: the failure source itself (provider capacity, credentials, host pressure, launcher or agent defects), the retry and recut machinery that should absorb transient causes, the classifiers that label the cause, or lane and pool choices that keep producing work the cause kills. ${NO_CHANGE}`,
    '',
    coverageText(read),
  ].join('\n');
}

function classItem(
  cell: FailureClassOutcomeTally,
  baseline: FailureClassBaseline,
  signals: FailureClassSignals,
  repo: string,
  read: RouterOutcomeRead,
  minJobs: number,
  minResolved: number,
  mergeGap: number,
): CloudBacklogItem {
  const cls = fieldText(cell.failure_class, MAX_CLASS_CHARS);
  const repoKey = repo.trim().toLowerCase();
  const id = `fail-class-${sha(`failure-class:${repoKey}:${cell.failure_class}`)}`;
  const repoName = fieldText(repo, 120);
  const title = (signals.merge_gap
    ? `Recorded failure class '${cls}' on ${repoName} trails clean jobs on held merges`
    : signals.revert_share
      ? `Recorded failure class '${cls}' on ${repoName} precedes recurring reverted merges`
      : `Recorded failure class '${cls}' on ${repoName} keeps finishing empty`
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: cellPrompt(cell, baseline, signals, repo, read, minJobs, minResolved, mergeGap),
    area: 'failure-classes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recorded failure-class cohorts whose realized
 * outcomes are measurably worse than the same repository's
 * no-recorded-failure cohort. Total: a missing or degraded jobs
 * ledger, an unreadable outcome set or any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function failureClassBacklogItems(opts: FailureClassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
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
    // an unknown outcome set, and unknown never becomes a verdict.
    if (read.state !== 'read') return [];
    const repoOutcomes = read.outcomes.filter((o) => repoMatches(o.repo, repo));
    if (repoOutcomes.length === 0) return [];
    const cells = foldFailureClassOutcomes(repoOutcomes);
    if (cells.length === 0) return [];
    const baseline = foldFailureClassBaseline(repoOutcomes);
    const minJobs = Math.max(1, opts.minJobs ?? FAILURE_CLASS_MIN_JOBS);
    const minResolved = Math.max(1, opts.minResolved ?? FAILURE_CLASS_MIN_RESOLVED);
    const mergeGap = opts.mergeGap ?? FAILURE_CLASS_MERGE_GAP;
    const candidates = cells
      .map((cell) => ({ cell, signals: failureClassSignals(cell, baseline, minResolved, mergeGap) }))
      .filter((entry) => entry.cell.jobs >= minJobs && (entry.signals.merge_gap || entry.signals.revert_share || entry.signals.empty_share))
      // Strongest recorded deficit first, then reverts, then empty finishes, then the fold's own order fields.
      .sort((a, b) =>
        ((b.signals.merge_gap ? (baseline.merge_rate ?? 0) - (b.cell.merge_rate ?? 0) : 0)
          - (a.signals.merge_gap ? (baseline.merge_rate ?? 0) - (a.cell.merge_rate ?? 0) : 0))
        || b.cell.reverted - a.cell.reverted
        || b.cell.empty - a.cell.empty
        || b.cell.jobs - a.cell.jobs
        || a.cell.failure_class.localeCompare(b.cell.failure_class));
    const limit = Math.max(1, Math.min(opts.limit ?? FAILURE_CLASS_BACKLOG_MAX_ITEMS, FAILURE_CLASS_BACKLOG_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map(({ cell, signals }) =>
      classItem(cell, baseline, signals, repo, read, minJobs, minResolved, mergeGap));
  } catch {
    return [];
  }
}
