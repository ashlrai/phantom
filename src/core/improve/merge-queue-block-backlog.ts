/**
 * Merge-queue blocker outcomes → self-improvement backlog items.
 *
 * The merge-events ledger's observer records what the merge queue was
 * doing with each standing pull request: `blocked` rows carry the
 * queue's own blocker vocabulary — `required_checks`, `review`,
 * `conflict`, `queue`, `other` — and the outcome fold joins the per-PR
 * evidence onto each router.outcome.v1 record as `o.merge_queue`
 * (src/core/router/outcomes.ts). foldMergeQueueReasonOutcomes
 * (src/core/router/merge-queue-reason-outcomes.ts) rolls those records
 * into one tally per recorded blocker reason — jobs, resolved merge
 * verdicts, held merges, reverts and the realized merge/CI/empty
 * rates — but until now the rollup only ever reached `phm router
 * outcomes`' printed cells: which recorded merge-queue blockers
 * precede held merges, which precede work that never resolves or
 * still finishes empty, and did the blocked PRs also record conflict,
 * check-failure, retry or recut friction stayed a report someone had
 * to run and read. mergeQueueBlockBacklogItems carries each adversely
 * resolving blocker cohort into discoverBacklog, so `phm improve
 * discover` and the scheduler's autoDiscover queue it exactly like
 * the sibling fleet-evidence sources beside it.
 *
 * A reason cell emits when its blocked cohort is recurring AND its
 * realized outcomes are measurably worse than the queue-observed
 * unblocked cohort on the same repository:
 *  - merge_gap: the cell's held-merge rate trails the no-block
 *    cohort's by MERGE_QUEUE_BLOCK_MERGE_GAP or more, both resolved
 *    denominators at MERGE_QUEUE_BLOCK_MIN_RESOLVED — the same
 *    comparative bar batch-cohort-backlog applies to batched-vs-solo.
 *  - revert_share: at least two standing reverts cover at least a
 *    third of at least MERGE_QUEUE_BLOCK_MIN_RESOLVED resolved
 *    verdicts — merges the blocker cohort produced that the fleet
 *    later undid, the batch-area feed's own revert bar.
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
 *  - Cells overlap by design: one PR routinely recorded several
 *    blockers, so `jobs` counts outcomes per reason, not distinct
 *    PRs, and a job joins each reason its record carries. The reason
 *    describes the PR's whole retained queue record — correlation
 *    with realized outcomes, never a causal claim about which block
 *    cost the merge.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null on a
 *    zero denominator — never zero-filled. The baseline cohort is
 *    the same repository's outcomes whose merge-queue record exists
 *    but carried no `blocked` row — same evidence channel, only the
 *    recorded block differs.
 *  - Dedup is downstream: the item id hashes the (repo, reason)
 *    identity — never the counts or rates — so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  foldMergeQueueReasonOutcomes,
  type MergeQueueReasonOutcomeTally,
} from '../router/merge-queue-reason-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcomeEvidenceRow,
  type RouterOutcomeRead,
} from '../router/outcomes.js';
import type { RouterOutcome } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the producer's blocker vocabulary is a closed five-value set. */
export const MERGE_QUEUE_BLOCK_MAX_ITEMS = 8;
const MERGE_QUEUE_BLOCK_ITEM_HARD_MAX = 16;
/** Blocked jobs a reason cell needs before its cohort counts as recurring. */
export const MERGE_QUEUE_BLOCK_MIN_JOBS = 4;
/** Resolved merge verdicts a cell or the baseline needs before rates mean anything. */
export const MERGE_QUEUE_BLOCK_MIN_RESOLVED = 6;
/** Held-merge-rate deficit against the no-block cohort that counts as adverse. */
export const MERGE_QUEUE_BLOCK_MERGE_GAP = 0.25;
/** Reverts a cell needs before the share signal can fire at all. */
const MERGE_QUEUE_BLOCK_MIN_REVERTS = 2;
/** The fleet owner bare repo names belong to — dispatchd's repo-cell vocabulary is this install's. */
const FLEET_OWNER = 'ashlrai';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded reason labels are a closed vocabulary; scrub and cap defensively before display. */
const MAX_REASON_CHARS = 64;

/** Options for mergeQueueBlockBacklogItems — every field optional except repo; tests inject dirs and the authority join. */
export interface MergeQueueBlockItemsOptions {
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
  /** Minimum blocked jobs per reason cell (default MERGE_QUEUE_BLOCK_MIN_JOBS). */
  minJobs?: number;
  /** Minimum resolved verdicts per cell and the baseline (default MERGE_QUEUE_BLOCK_MIN_RESOLVED). */
  minResolved?: number;
  /** Held-merge-rate gap against the no-block cohort (default MERGE_QUEUE_BLOCK_MERGE_GAP). */
  mergeGap?: number;
  /** Most items one call emits (default MERGE_QUEUE_BLOCK_MAX_ITEMS, hard-capped). */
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

/** The queue-observed unblocked cohort's realized merge tallies — the comparison baseline. */
export interface MergeQueueBlockBaseline {
  /** Outcomes whose merge-queue record exists and carried no blocked row. */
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
 * Pure: tally the no-blocked-reason cohort — outcomes whose
 * `merge_queue` record exists (the PR went through queue observation)
 * but whose `blocked_reasons` list is empty. Same evidence channel as
 * the reason cells, only the recorded block differs.
 */
export function foldMergeQueueBlockBaseline(outcomes: readonly RouterOutcome[]): MergeQueueBlockBaseline {
  let jobs = 0;
  let resolved = 0;
  let held = 0;
  let reverted = 0;
  for (const o of outcomes) {
    const mq = o.merge_queue;
    if (mq === null || mq.blocked_reasons.length > 0) continue;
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

/** Which adverse signals a reason cell crossed against the baseline; both denominators must be deep enough. */
export interface MergeQueueBlockSignals {
  /** The cell's held-merge rate trails the no-block cohort's by the recorded gap. */
  merge_gap: boolean;
  /** Standing reverts cover at least a third of the cell's resolved verdicts. */
  revert_share: boolean;
}

/** Pure: which adverse signals the cell tallies cross. */
export function mergeQueueBlockSignals(
  cell: MergeQueueReasonOutcomeTally,
  baseline: MergeQueueBlockBaseline,
  minResolved: number,
  mergeGap: number,
): MergeQueueBlockSignals {
  return {
    merge_gap: cell.resolved >= minResolved
      && baseline.resolved >= minResolved
      && cell.merge_rate !== null && baseline.merge_rate !== null
      && baseline.merge_rate - cell.merge_rate >= mergeGap,
    revert_share: cell.resolved >= minResolved
      && cell.reverted >= MERGE_QUEUE_BLOCK_MIN_REVERTS
      && cell.reverted * 3 >= cell.resolved,
  };
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE =
  'If the window has rolled forward, the blocked cohort\'s recorded verdicts recovered on their own (a since-fixed review pipeline, queue observer or required-check flake the fleet already absorbed), the adverse rows trace to a one-off incident, the cause is owner-side state this repo does not own (branch protection, required-check configuration, GitHub-side review policy), or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** What each recorded blocker reason points the session at first — the queue's own classification, verbatim. */
const REASON_GUIDANCE: Record<string, string> = {
  review:
    'The queue\'s classifier recorded these PRs waiting on review. Check whether the bottleneck is fleet-side review machinery — cross-review capacity and verdict latency (fleet/cross-review.jsonl, `phm fleet xreview`), the review-load join and auto-merge thresholds — or repo-side approval policy the fleet cannot change; a lane or pool whose PRs keep stalling here may need different review routing, not more attempts.',
  queue:
    'The queue\'s classifier recorded these PRs stalled inside merge-queue ordering itself — congestion, batching or landing position rather than any check or review verdict. Check the merge queue observer\'s batching and landing cadence, queue depth against fleet merge throughput, and whether serialized landing is the recorded cause; `phm router outcomes`\'s merge_wait and merge-latency reads carry the delay evidence.',
  required_checks:
    'The queue\'s classifier recorded these PRs stalled on required checks not yet green. Check CI capacity and the required-check set\'s own health — flaky or slow required checks, queue wait versus run time — and whether the sibling fleet-ci-failure items already own the per-outcome CI verdicts; the merge-queue block is the queue-side view of the same red.',
  conflict:
    'The queue\'s classifier recorded these PRs stalled on merge conflicts. The fleet-dirty outcome-learning pattern already cuts conflicts per (resource, model, job type, repo) cell; this item is the fleet-wide per-reason rollup — check whether the conflicts cluster on particular lanes, repos or recut cadence before changing anything, and whether the recut machinery is re-basing onto stale bases.',
  other:
    'The queue\'s classifier recorded these PRs stalled on a blocker outside the named vocabulary. Inspect the PRs\' merge-events.jsonl blocked rows and surrounding queue events for the recorded context — the reason label is the producer\'s catch-all, so the row context is the evidence.',
};

const EVIDENCE =
  'The evidence is metrics/merge-events.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into per-PR `owner/repo#n` merge-queue evidence and joined onto each job\'s router.outcome.v1 record through its standing canonical PR claim — contested or foreign claims never attribute another PR\'s queue record. `blocked` rows carry the queue\'s closed five-value blocker vocabulary (`required_checks`, `review`, `conflict`, `queue`, `other`); foldMergeQueueReasonOutcomes (src/core/router/merge-queue-reason-outcomes.ts) tallies each distinct recorded reason against the realized merge, CI-first-pass, cost, wall and empty verdicts of the jobs whose PRs carried it, and this feed\'s baseline is the same repository\'s outcomes whose merge-queue record exists but recorded no blocked row. `phm router outcomes --json` prints the same merge_queue fields per job and its merge_queue_reasons block; cells overlap by design — one PR routinely recorded several blockers — so jobs counts outcomes per reason, never distinct PRs, and the reason describes the PR\'s whole retained queue record: correlation with realized outcomes, never a causal claim about which block cost the merge.';

const REPRO =
  'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job carrying the `merge_queue` field — blocked_reasons, conflicts, check_failures, retries, recuts and the auto-merge toggle — and the merge_queue_reasons block tallies the same per-reason cells this feed scores; split the records by the job\'s recorded repo, tally each reason cohort\'s jobs/resolved/held/reverted against the no-blocked-reason cohort\'s, and every rate stays over its own recorded denominator, unknown staying unknown.';

/** Ledger health worth naming in a prompt: a degraded merge-events join means the quoted cells are recorded floors. */
function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.truncated) parts.push('the jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older outcomes may exist beyond the retained window');
  // merge_queue is the whole evidence basis: a degraded merge-events
  // join means fewer outcomes carry queue records at all — name it.
  if (read.merge_events_state !== 'read') {
    parts.push(`the merge-events ledger is ${read.merge_events_state}, so merge_queue joins are missing — blocked cohorts cover only outcomes whose PR record still parsed`);
  } else if (read.merge_events_truncated) {
    parts.push('the merge-events read is a bounded newest-bytes tail, so merge_queue joins cover only the newest queue records — older PRs read as having no recorded block');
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
  cell: MergeQueueReasonOutcomeTally,
  baseline: MergeQueueBlockBaseline,
  signals: MergeQueueBlockSignals,
  repo: string,
  read: RouterOutcomeRead,
  minJobs: number,
  minResolved: number,
  mergeGap: number,
): string {
  const reason = fieldText(cell.reason, MAX_REASON_CHARS);
  const repoName = fieldText(repo, 120);
  const hit = [
    ...(signals.merge_gap ? ['merge_gap'] : []),
    ...(signals.revert_share ? ['revert_share'] : []),
  ];
  const lines: string[] = [];
  if (signals.merge_gap) {
    const gap = (baseline.merge_rate ?? 0) - (cell.merge_rate ?? 0);
    lines.push(
      `merge_gap: '${reason}'-blocked jobs resolved ${cell.resolved} merge verdicts at a ${rate(cell.merge_rate)} held-merge rate — ${gap.toFixed(3)} below the ${rate(baseline.merge_rate)} the same repository's queue-observed unblocked cohort realized over ${baseline.resolved} resolved verdicts.`,
    );
  }
  if (signals.revert_share) {
    lines.push(
      `revert_share: ${cell.reverted} of the cohort's ${cell.resolved} resolved merges were recorded as reverted — at least a third of the resolved verdicts the fleet later undid.`,
    );
  }
  const context = `The cohort: ${cell.jobs} outcome(s) whose standing PR's merge-queue record blocked for '${reason}' (cells overlap — one PR can carry several reasons); ${cell.resolved} resolved a merge verdict (${cell.held} held, ${cell.reverted} reverted), ${cell.ci_first_pass_known} recorded a CI first-pass verdict (${rate(cell.ci_first_pass_rate)}), ${cell.empty_known} recorded an empty-diff verdict (${rate(cell.empty_rate)}). Co-recorded queue friction inside the cohort: conflicts ${cell.conflicts}, failed check observations ${cell.check_failures}, merge-retry requests ${cell.retries}, recut requests ${cell.recuts} — job counts, never rates.`;
  const baselineLine = `Baseline — queue-observed, no recorded block, same repository: ${baseline.jobs} outcome(s), ${baseline.resolved} resolved (${baseline.held} held, ${baseline.reverted} reverted), merge_rate ${rate(baseline.merge_rate)}.`;
  return [
    `Phantom's merge queue kept recording '${reason}' blocks on ${repoName} pull requests whose jobs then realized weak merge outcomes (${hit.join(' and ')}) — the self-improvement work this backlog exists for.`,
    '',
    ...lines,
    '',
    context,
    '',
    baselineLine,
    '',
    `Bars: a cell emits at ${minJobs}+ blocked jobs and a signal needs ${minResolved}+ resolved verdicts on both sides — merge_gap at a >= ${mergeGap} held-merge-rate deficit, revert_share at >= ${MERGE_QUEUE_BLOCK_MIN_REVERTS} reverts covering >= a third of resolved. ${REASON_GUIDANCE[cell.reason] ?? REASON_GUIDANCE['other']!}`,
    '',
    EVIDENCE,
    '',
    REPRO,
    '',
    `The tallies are evidence, not the defect — the blocked cohort and the unblocked cohort differ in composition by construction (the queue blocks the PRs that need blocking; easy PRs may never record a block), so what is in scope is whether the recorded contrast has a machinery cause this repository owns: the merge-queue observer's classification or cadence, review and check capacity the fleet runs, recut/retry handling, or lane and pool choices that keep producing PRs the queue cannot land. ${NO_CHANGE}`,
    '',
    coverageText(read),
  ].join('\n');
}

function blockItem(
  cell: MergeQueueReasonOutcomeTally,
  baseline: MergeQueueBlockBaseline,
  signals: MergeQueueBlockSignals,
  repo: string,
  read: RouterOutcomeRead,
  minJobs: number,
  minResolved: number,
  mergeGap: number,
): CloudBacklogItem {
  const reason = fieldText(cell.reason, MAX_REASON_CHARS);
  const repoKey = repo.trim().toLowerCase();
  const id = `mq-block-${sha(`merge-queue-block:${repoKey}:${cell.reason}`)}`;
  const repoName = fieldText(repo, 120);
  const title = (signals.merge_gap
    ? `Merge-queue '${reason}' blocks on ${repoName} trail unblocked PRs on held merges`
    : `Merge-queue '${reason}' blocks on ${repoName} precede recurring reverted merges`
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: cellPrompt(cell, baseline, signals, repo, read, minJobs, minResolved, mergeGap),
    area: 'merge-queue-blocks',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for merge-queue blocker cohorts whose realized merge
 * outcomes are measurably worse than the same repository's
 * queue-observed unblocked cohort. Total: a missing or degraded jobs
 * ledger, an unreadable outcome set or any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function mergeQueueBlockBacklogItems(opts: MergeQueueBlockItemsOptions): Promise<CloudBacklogItem[]> {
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
    const cells = foldMergeQueueReasonOutcomes(repoOutcomes);
    if (cells.length === 0) return [];
    const baseline = foldMergeQueueBlockBaseline(repoOutcomes);
    const minJobs = Math.max(1, opts.minJobs ?? MERGE_QUEUE_BLOCK_MIN_JOBS);
    const minResolved = Math.max(1, opts.minResolved ?? MERGE_QUEUE_BLOCK_MIN_RESOLVED);
    const mergeGap = opts.mergeGap ?? MERGE_QUEUE_BLOCK_MERGE_GAP;
    const candidates = cells
      .map((cell) => ({ cell, signals: mergeQueueBlockSignals(cell, baseline, minResolved, mergeGap) }))
      .filter((entry) => entry.cell.jobs >= minJobs && (entry.signals.merge_gap || entry.signals.revert_share))
      // Strongest recorded deficit first, then reverts, then the fold's own order fields.
      .sort((a, b) =>
        ((b.signals.merge_gap ? (baseline.merge_rate ?? 0) - (b.cell.merge_rate ?? 0) : 0)
          - (a.signals.merge_gap ? (baseline.merge_rate ?? 0) - (a.cell.merge_rate ?? 0) : 0))
        || b.cell.reverted - a.cell.reverted
        || b.cell.jobs - a.cell.jobs
        || a.cell.reason.localeCompare(b.cell.reason));
    const limit = Math.max(1, Math.min(opts.limit ?? MERGE_QUEUE_BLOCK_MAX_ITEMS, MERGE_QUEUE_BLOCK_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map(({ cell, signals }) =>
      blockItem(cell, baseline, signals, repo, read, minJobs, minResolved, mergeGap));
  } catch {
    return [];
  }
}
