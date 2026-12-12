/**
 * Batch source-area outcome evidence → self-improvement backlog items.
 *
 * contrib/mac/batcher.py groups related ready lines into one batch
 * session per repo and code area, and dispatchd.py's batch_claim
 * metric() stamps the shared batch's `area` — area_of's output:
 * `src/<a>/<b>`, `<top>/<a>`, `test/<a>` or the `family:<PFX>` job-id
 * fallback — on every member's claim receipt in metrics/jobs.jsonl.
 * src/core/router/outcomes.ts folds that label onto each member's
 * router.outcome.v1 record as `area` under the newest-claim-stands
 * rule, so the batch's own grouping of the fleet's dispatched work
 * reaches the outcome fold instead of stopping at the ledger row.
 *
 * Until now nothing consumed it there: pr-lifecycle.ts reads the same
 * field for the telemetry channel's pr.areas stamp on merged pull
 * requests, but no outcome tally, eval group, weight proposal or
 * backlog feed ever joined area → verdict. The per-repo, per-tier,
 * per-model and per-arm tallions `phm router outcomes` prints answer
 * "which allocation axis's work holds" — and the batch area is the
 * fleet's own statement of WHICH CODE the batched work touched, the
 * axis no other tally covers: two repos' jobs can share
 * `src/core/improve`, and a repo's jobs spread across every area its
 * prompts name. So "which source areas' batched jobs actually produce
 * held merges and diffs — and which keep finishing empty or coming
 * back reverted while the market keeps feeding them batches" stayed
 * unanswerable as recorded evidence.
 *
 * This feed folds the retained outcome window per recorded area
 * (foldBatchAreaOutcomes — the same per-cell tally shape the router
 * report's repo/arm/model/tier blocks use, plus the member's recorded
 * task_outcome word) and emits an item for each area cell whose
 * recorded verdicts cross an adverse bar:
 *
 *  - Recurring no-diff finishes. `empty === true` on a member's finish
 *    row is the fleet's recorded verdict that the job ran and produced
 *    no diff — work consumed, nothing shipped, and no merge verdict
 *    ever reached. An area where no-diff finishes are both recurring
 *    (>= BATCH_AREA_MIN_EMPTY absolute) and the majority of recorded
 *    finish verdicts (>= half of empty_known, itself >=
 *    BATCH_AREA_EMPTY_MIN_KNOWN) is spending batch attention on work
 *    that keeps yielding nothing — prompts naming already-done or
 *    unimplementable scope, area_of grouping unrelated tiny tasks
 *    into sessions that skip them, or an area whose ready lines are
 *    systematically stale.
 *
 *  - Recurring reverted merges. `merged === true` with `reverted ===
 *    true` is the fleet's standing revert record — the merge landed
 *    and was later undone. An area where reverts recur (>=
 *    BATCH_AREA_MIN_REVERTED) and cover at least a third of its
 *    resolved merge verdicts (resolved >= BATCH_AREA_MIN_RESOLVED) is
 *    shipping changes that do not hold — area-local flaky tests, work
 *    that conflicts with concurrent merges, or prompts that produce
 *    subtly-wrong edits the revert pass keeps catching.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a cell.
 *  - The area is the recorded label only, verbatim. An outcome joins a
 *    cell when `area` is non-null — the standing claim's usable
 *    batch_claim label; unbatched work carries none and contributes
 *    to no cell, the untallied remainder never guessed onto an area.
 *    `family:<PFX>` job-id fallbacks and directory labels stay
 *    distinct recorded labels exactly as batcher.area_of wrote them.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded; `merge_rate`, every `*_rate`
 *    and every `*_mean` stays null when its own denominator recorded
 *    nothing — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Recurring means the recorded bars above, nothing looser: one
 *    empty finish or one revert never queues a session, and a
 *    truncated tail read marks every quoted count a recorded floor,
 *    not a total.
 *  - Fleet machinery only: the ledgers describe this install's
 *    dispatch and merge record and carry no repository column of
 *    their own, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the (area, signal)
 *    identity — never counts, rates, job ids or timestamps — so a
 *    refresh re-derives the same id while the cell stays material, a
 *    recovered cell simply stops re-adding, and quoted tallies never
 *    spawn twin items.
 *  - Each prompt also quotes up to BATCH_AREA_MAX_EXAMPLES recorded
 *    adverse job_id values for its signal — foldBatchAreaJobExamples
 *    names the same outcomes the tallies count (`empty === true` for
 *    the no-diff cell, `merged === true` with `reverted === true` for
 *    the reverted cell) under the same prompt-safe id shape the
 *    sibling job-id quoting feeds apply. The pointers are recorded
 *    job_ids only — a session greps the jobs ledger straight to each
 *    one's claim, launch, finish and publish rows and its `batch`
 *    session instead of re-scanning the retained tail; counts are
 *    unchanged and unknown stays unknown.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the batch_claim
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
import {
  foldBatchAreaOutcomes,
  type BatchAreaOutcomeTally,
} from '../router/batch-area-outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

export {
  BATCH_AREA_MAX_CELLS,
  foldBatchAreaOutcomes,
  type BatchAreaOutcomeTally,
} from '../router/batch-area-outcomes.js';

/** Items one call may emit; area cells are bounded by the batch vocabulary's diversity. */
export const BATCH_AREA_BACKLOG_MAX_ITEMS = 8;
const BATCH_AREA_ITEM_HARD_MAX = 25;
/**
 * No-diff bar: an area cell emits the empty-finish item only with at
 * least this many recorded finish verdicts, at least
 * BATCH_AREA_MIN_EMPTY of them `empty === true`, and empties at least
 * half of the known verdicts — recurring AND predominant, so a single
 * bad batch or a mostly-healthy area never queues a session.
 */
export const BATCH_AREA_EMPTY_MIN_KNOWN = 4;
export const BATCH_AREA_MIN_EMPTY = 3;
/**
 * Reverted-merge bar: an area cell emits the reverted item only with
 * at least this many resolved merge verdicts, at least
 * BATCH_AREA_MIN_REVERTED standing reverts, and reverts covering at
 * least a third of resolved — recurring AND material, so ordinary
 * attrition on a high-volume area never queues a session.
 */
export const BATCH_AREA_MIN_RESOLVED = 6;
export const BATCH_AREA_MIN_REVERTED = 2;
/**
 * Adverse job ids quoted per (area, signal) — recorded pointers the
 * prompt hands the session so it can grep <runs>/metrics/jobs.jsonl
 * straight to each adverse job's claim, launch, finish and publish rows
 * (and the `batch` session id its rows carry) instead of re-scanning the
 * retained tail for candidates. First-seen order; more adverse jobs than
 * this still count in the cell tallies, only the named examples cap.
 */
export const BATCH_AREA_MAX_EXAMPLES = 3;
/**
 * Job ids are quoted verbatim into the agent-facing prompt, so only the
 * bounded identifier shape the sibling job-id quoting feeds apply
 * (disk-guard-backlog's SAFE_JOB_ID, test-supply-derive-backlog's) may
 * become a pointer — a ledger row carrying anything else still counts in
 * the tallies, it just is never named.
 */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: outcome evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Signal bars — the recorded-evidence thresholds each cell must cross
// ---------------------------------------------------------------------------

export interface BatchAreaSignals {
  /** Recurring no-diff finishes: enough known verdicts, enough empties, empties the majority. */
  empty: boolean;
  /** Recurring reverted merges: enough resolved verdicts, enough reverts, reverts a material share. */
  reverted: boolean;
}

/** Pure: which adverse signals a cell's recorded tallies cross. */
export function batchAreaSignals(cell: BatchAreaOutcomeTally): BatchAreaSignals {
  return {
    empty: cell.empty_known >= BATCH_AREA_EMPTY_MIN_KNOWN
      && cell.empty >= BATCH_AREA_MIN_EMPTY
      && cell.empty * 2 >= cell.empty_known,
    reverted: cell.resolved >= BATCH_AREA_MIN_RESOLVED
      && cell.reverted >= BATCH_AREA_MIN_REVERTED
      && cell.reverted * 3 >= cell.resolved,
  };
}

// ---------------------------------------------------------------------------
// Adverse job-id pointers — recorded examples each prompt quotes
// ---------------------------------------------------------------------------

/** The recorded job_id pointers one area cell's prompts quote, split by signal. */
export interface BatchAreaJobExamples {
  /** job_ids of this area's recorded no-diff finish outcomes (`empty === true`), first-seen order, capped. */
  empty: string[];
  /** job_ids of this area's recorded merged-then-reverted outcomes (`merged === true` with `reverted === true`), first-seen order, capped. */
  reverted: string[];
}

/**
 * Pure: collect the recorded adverse job_ids per area the prompts quote
 * as pointers — the same outcomes the cell tallies count, named so the
 * session reaches each one's ledger rows directly. An outcome joins a
 * list only under the signal's own recorded predicate (`empty === true`
 * for the no-diff cell, `merged === true && reverted === true` for the
 * reverted cell), only when its job_id fits the prompt-safe shape, and
 * only until the per-signal cap — a malformed or repeated id still counts
 * in the tallies, it is just never named. Areas with no adverse outcome
 * record no entry; outcomes with `area === null` join no list, the same
 * unbatched exclusion the cell fold applies.
 */
export function foldBatchAreaJobExamples(
  outcomes: readonly RouterOutcome[],
): Map<string, BatchAreaJobExamples> {
  const byArea = new Map<string, BatchAreaJobExamples>();
  const push = (list: string[], jobId: string): void => {
    if (list.length < BATCH_AREA_MAX_EXAMPLES && SAFE_JOB_ID.test(jobId) && !list.includes(jobId)) {
      list.push(jobId);
    }
  };
  for (const o of outcomes) {
    if (o.area === null) continue;
    const isEmpty = o.empty === true;
    const isReverted = o.merged === true && o.reverted === true;
    if (!isEmpty && !isReverted) continue;
    let ex = byArea.get(o.area);
    if (ex === undefined) {
      ex = { empty: [], reverted: [] };
      byArea.set(o.area, ex);
    }
    if (isEmpty) push(ex.empty, o.job_id);
    if (isReverted) push(ex.reverted, o.job_id);
  }
  return byArea;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the area\'s recorded verdicts recovered on their own (a since-fixed prompt set, a since-repaired batch grouping, a since-merged prerequisite the work depended on), the adverse rows trace to a one-off incident the fleet already absorbed, the cause is owner-side state this repo does not own, or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. contrib/mac/dispatchd.py\'s batch_claim rows stamp `area` — the shared batch\'s batcher.area_of label (`src/<a>/<b>`, `<top>/<a>`, `test/<a>` or `family:<PFX>`) — on every member\'s claim receipt, and the fold keeps the newest claim\'s usable label: unbatched jobs record none and join no cell. `empty` is the member finish row\'s recorded no-diff verdict; `merged`/`reverted` are the standing merge and revert verdicts joined from the merge-events, reward-signal, authority and revert-outcomes ledgers; `task_outcome` is the member\'s recorded end-of-session word (done/skipped/failed/deferred/unreported).';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job carrying the `area` field; group the records by `area` and tally jobs, resolved (merged non-null), held (merged true, reverted not true), reverted (merged true, reverted true), the recorded empty verdicts and the task_outcome words — every rate over its own recorded denominator, unknown staying unknown.';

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

/** The cell's recorded tallies in one compact line every prompt quotes — denominators named, unknowns never zero-filled. */
function talliesText(cell: BatchAreaOutcomeTally): string {
  const parts = [
    `jobs=${cell.jobs}`,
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
  return parts.join(' ');
}

/** The recorded task_outcome word mix as prompt context — member session verdicts the merge/empty tallies cannot see. */
function taskText(cell: BatchAreaOutcomeTally): string {
  if (cell.task_known === 0) return '';
  return ` The same members' recorded task_outcome words: done ${cell.task_done}, skipped ${cell.task_skipped}, failed ${cell.task_failed}, deferred ${cell.task_deferred}, unreported ${cell.task_unreported} of ${cell.task_known} recorded.`;
}

/**
 * The recorded adverse job ids as prompt pointers — each names a
 * job_id in the same jobs ledger, so the session greps straight to that
 * job's claim, launch, finish and publish rows (and the `batch` session
 * id its rows carry) instead of re-scanning the retained tail. Empty
 * when the fold recorded none, never a guessed pointer.
 */
function examplesText(examples: readonly string[]): string {
  if (examples.length === 0) return '';
  return ` Recorded adverse job ids: ${examples.join(', ')} — each is a job_id in the same jobs ledger; grep metrics/jobs.jsonl for one to reach that job's claim, launch, finish and publish rows and its recorded \`batch\` session.`;
}

function emptyPrompt(cell: BatchAreaOutcomeTally, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): string {
  const area = scrubSecrets(cell.area).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 200);
  const lead = `Batched jobs keep finishing with no diff in ${area} — ${cell.empty} recorded no-diff finish(es) across ${cell.empty_known} recorded finish verdict(s) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The empty finishes are evidence, not the defect — what is in scope is why this area's batched work keeps yielding nothing: prompts that name already-landed or unimplementable scope (check the ready lines and prompt files the area's jobs carried), batcher.area_of grouping unrelated tiny tasks into sessions whose members skip or produce nothing, stale ready lines the empty-gate should have caught earlier, or member specs too coupled for one session to finish. Check whether the area's recent batches correlate with particular lanes, tiers or job families before changing anything; the batch machinery itself is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for ${area}: ${talliesText(cell)}.${examplesText(examples)}${taskText(cell)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function revertedPrompt(cell: BatchAreaOutcomeTally, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): string {
  const area = scrubSecrets(cell.area).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 200);
  const lead = `Merges from ${area} keep coming back reverted — ${cell.reverted} standing reverts across ${cell.resolved} resolved merge verdict(s) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The reverts are evidence, not the defect — what is in scope is why this area's merged work does not hold: area-local flaky or over-strict tests the merged change breaks, edits that conflict with concurrent merges landing in the same files, prompts that produce subtly-wrong changes the revert pass keeps catching, or ready lines whose scope sprawls past what one review can verify. Check whether the area's reverts cluster on particular lanes, tiers or job families and whether the reverted PRs share files or themes before changing anything; the merge and revert machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for ${area}: ${talliesText(cell)}.${examplesText(examples)}${taskText(cell)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function emptyItem(cell: BatchAreaOutcomeTally, repo: string, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): CloudBacklogItem {
  const title = `Batched jobs keep finishing with no diff in ${cell.area}`;
  const id = `batch-area-empty-${sha(`batch-area:${cell.area}:empty`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: emptyPrompt(cell, read, partial, examples),
    area: 'batch-area-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function revertedItem(cell: BatchAreaOutcomeTally, repo: string, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): CloudBacklogItem {
  const title = `Merges from ${cell.area} keep coming back reverted`;
  const id = `batch-area-reverted-${sha(`batch-area:${cell.area}:reverted`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: revertedPrompt(cell, read, partial, examples),
    area: 'batch-area-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface BatchAreaBacklogOptions {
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
  /** Most items one call emits (default BATCH_AREA_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for area cells whose recorded batch outcomes cross an
 * adverse bar — recurring no-diff finishes or recurring reverted
 * merges. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function batchAreaBacklogItems(opts: BatchAreaBacklogOptions): Promise<CloudBacklogItem[]> {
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
    // an unknown outcome set, and unknown never becomes a cell.
    if (read.state !== 'read') return [];
    const cells = foldBatchAreaOutcomes(read.outcomes);
    // A truncated tail or degraded side ledger can only hide rows — the
    // counts are recorded floors, so prompts say so.
    const partial = read.truncated
      || read.spend_state !== 'read' || read.market_state !== 'read'
      || read.empty_tag_state !== 'read' || read.merge_events_state !== 'read'
      || read.revert_ledger_state !== 'read' || read.reward_state !== 'read'
      || read.launch_cost_state !== 'read' || read.cross_review_state !== 'read'
      || read.review_signal_state !== 'read';
    const limit = Math.max(1, Math.min(opts.limit ?? BATCH_AREA_BACKLOG_MAX_ITEMS, BATCH_AREA_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    // The same retained outcomes, folded a second time for the recorded
    // adverse job ids each qualifying cell's prompt quotes as pointers.
    const examplesByArea = foldBatchAreaJobExamples(read.outcomes);
    for (const cell of cells) {
      const signals = batchAreaSignals(cell);
      const examples = examplesByArea.get(cell.area);
      if (signals.empty) items.push(emptyItem(cell, repo, read, partial, examples?.empty ?? []));
      if (signals.reverted) items.push(revertedItem(cell, repo, read, partial, examples?.reverted ?? []));
      if (items.length >= limit) break;
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
