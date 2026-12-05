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
 *    identity — never counts, rates or timestamps — so a refresh
 *    re-derives the same id while the cell stays material, a
 *    recovered cell simply stops re-adding, and quoted tallies never
 *    spawn twin items.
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
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; area cells are bounded by the batch vocabulary's diversity. */
export const BATCH_AREA_BACKLOG_MAX_ITEMS = 8;
const BATCH_AREA_ITEM_HARD_MAX = 25;
/** Area cells one fold returns; the cap bounds a pathological ledger, never the honest vocabulary. */
export const BATCH_AREA_MAX_CELLS = 64;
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
// Fold — per recorded batch area over the retained outcome window
// ---------------------------------------------------------------------------

export interface BatchAreaOutcomeTally {
  /** The recorded batch area label — batcher.area_of's output verbatim (`src/<a>/<b>`, `<top>/<a>`, `test/<a>`, `family:<PFX>`). */
  area: string;
  /** Outcomes in the retained window carrying this recorded area (batched member jobs only — unbatched work records none). */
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
  /** Of those, outcomes whose member `task_outcome` row recorded a recognized end-of-session word. */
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
}

interface AreaCell {
  area: string;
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
}

/**
 * Pure: tally the recorded batch area label across an outcome set —
 * the retained jobs-ledger window `readRouterOutcomes` folds. Cells
 * sort by jobs descending then area ascending and cap at
 * BATCH_AREA_MAX_CELLS with the largest kept. Every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldBatchAreaOutcomes(outcomes: readonly RouterOutcome[]): BatchAreaOutcomeTally[] {
  const cells = new Map<string, AreaCell>();
  for (const o of outcomes) {
    if (o.area === null) continue;
    const cell = cells.get(o.area) ?? {
      area: o.area, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
      taskKnown: 0, taskDone: 0, taskSkipped: 0, taskFailed: 0, taskDeferred: 0, taskUnreported: 0,
    };
    cell.jobs += 1;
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
    if (o.task_outcome !== null && TASK_OUTCOME_WORDS.has(o.task_outcome)) {
      cell.taskKnown += 1;
      if (o.task_outcome === 'done') cell.taskDone += 1;
      else if (o.task_outcome === 'skipped') cell.taskSkipped += 1;
      else if (o.task_outcome === 'failed') cell.taskFailed += 1;
      else if (o.task_outcome === 'deferred') cell.taskDeferred += 1;
      else cell.taskUnreported += 1;
    }
    cells.set(o.area, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.area.localeCompare(b.area))
    .slice(0, BATCH_AREA_MAX_CELLS)
    .map((c) => ({
      area: c.area,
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
    }));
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

function emptyPrompt(cell: BatchAreaOutcomeTally, read: RouterOutcomeRead, partial: boolean): string {
  const area = scrubSecrets(cell.area).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 200);
  const lead = `Batched jobs keep finishing with no diff in ${area} — ${cell.empty} recorded no-diff finish(es) across ${cell.empty_known} recorded finish verdict(s) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The empty finishes are evidence, not the defect — what is in scope is why this area's batched work keeps yielding nothing: prompts that name already-landed or unimplementable scope (check the ready lines and prompt files the area's jobs carried), batcher.area_of grouping unrelated tiny tasks into sessions whose members skip or produce nothing, stale ready lines the empty-gate should have caught earlier, or member specs too coupled for one session to finish. Check whether the area's recent batches correlate with particular lanes, tiers or job families before changing anything; the batch machinery itself is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for ${area}: ${talliesText(cell)}.${taskText(cell)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function revertedPrompt(cell: BatchAreaOutcomeTally, read: RouterOutcomeRead, partial: boolean): string {
  const area = scrubSecrets(cell.area).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 200);
  const lead = `Merges from ${area} keep coming back reverted — ${cell.reverted} standing reverts across ${cell.resolved} resolved merge verdict(s) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The reverts are evidence, not the defect — what is in scope is why this area's merged work does not hold: area-local flaky or over-strict tests the merged change breaks, edits that conflict with concurrent merges landing in the same files, prompts that produce subtly-wrong changes the revert pass keeps catching, or ready lines whose scope sprawls past what one review can verify. Check whether the area's reverts cluster on particular lanes, tiers or job families and whether the reverted PRs share files or themes before changing anything; the merge and revert machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for ${area}: ${talliesText(cell)}.${taskText(cell)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function emptyItem(cell: BatchAreaOutcomeTally, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const title = `Batched jobs keep finishing with no diff in ${cell.area}`;
  const id = `batch-area-empty-${sha(`batch-area:${cell.area}:empty`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: emptyPrompt(cell, read, partial),
    area: 'batch-area-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function revertedItem(cell: BatchAreaOutcomeTally, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const title = `Merges from ${cell.area} keep coming back reverted`;
  const id = `batch-area-reverted-${sha(`batch-area:${cell.area}:reverted`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: revertedPrompt(cell, read, partial),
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
    for (const cell of cells) {
      const signals = batchAreaSignals(cell);
      if (signals.empty) items.push(emptyItem(cell, repo, read, partial));
      if (signals.reverted) items.push(revertedItem(cell, repo, read, partial));
      if (items.length >= limit) break;
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
