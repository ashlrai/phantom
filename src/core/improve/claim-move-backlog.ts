/**
 * Claim lane-move outcome evidence → self-improvement backlog items.
 *
 * dispatchd's `claim`/`batch_claim` rows journal the launch's own
 * routing decision beside the lane it ran on: when the newest claim
 * left the job's recorded lane hint, the row spreads the reason the
 * fleet moved it — the work market's `resource_fit` /
 * `unknown_preference` / `preferred_lane_fallback` chooser verdicts
 * on solo claims, the literal `batch_session` when a batch member
 * moved lanes with its session — and src/core/router/outcomes.ts
 * keeps the newest claim's verdict as router.outcome.v1
 * `lane_hint`/`lane_override` with `lane` naming the lane the job
 * actually ran, under the same newest-claim-stands rule every other
 * claim-side label follows.
 *
 * foldClaimMoveOutcomes (src/core/router/claim-move-outcomes.ts)
 * rolls those standing pairs into per-(lane_hint → lane) cells —
 * jobs, resolved, held and reverted merges, the held-merge rate, CI
 * first-pass rate, mean cost and wall, the recorded empty-finish
 * verdict, a nested tally of the cell's override reasons, and the
 * launch-vs-decision fidelity counts (`market_matched`/
 * `market_diverged`) — and `phm router outcomes --json` prints the
 * same cells as its `claim_moves` block. Until now that block was
 * the fold's only consumer: a report someone had to run and read.
 * The per-job `lane_hint=`/`lane_override=` labels, the weight
 * fold's per-group `lane_overrides_known`/`lane_override_reasons`
 * diagnostics (counts inside proposal cohorts, never joined to
 * outcomes) and `phm fleet unfed`'s fleet-wide override count all
 * see slices of the same evidence — none answers "which recorded
 * lane move keeps producing work that finishes empty or comes back
 * reverted" as recurring recorded cells.
 *
 * This feed folds the retained outcome window per recorded
 * (lane_hint → lane) pair and emits an item for each cell whose
 * recorded verdicts cross an adverse bar:
 *
 *  - Recurring no-diff finishes. `empty === true` on a job's finish
 *    row is the fleet's recorded verdict that the job ran and
 *    produced no diff — work consumed, nothing shipped, and no merge
 *    verdict ever reached. A move cohort where no-diff finishes are
 *    both recurring (>= CLAIM_MOVE_MIN_EMPTY absolute) and the
 *    majority of recorded finish verdicts (>= half of empty_known,
 *    itself >= CLAIM_MOVE_EMPTY_MIN_KNOWN) is the fleet spending
 *    dispatches on moves that keep yielding nothing — capacity
 *    pressure herding unfinishable work onto a lane, hints the
 *    market cannot honor, or work classes a lane systematically
 *    empties on.
 *
 *  - Recurring reverted merges. `merged === true` with `reverted ===
 *    true` is the fleet's standing revert record — the merge landed
 *    and was later undone. A move cohort where reverts recur (>=
 *    CLAIM_MOVE_MIN_REVERTED) and cover at least a third of its
 *    resolved merge verdicts (resolved >= CLAIM_MOVE_MIN_RESOLVED) is
 *    shipping through that move changes that do not hold — a lane
 *    whose merges keep getting reverted, or task shapes the moved-to
 *    lane handles just well enough to land and not well enough to
 *    stay.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a cell.
 *  - The pair is the recorded claim's own halves, verbatim. An
 *    outcome joins a cell only when its newest claim recorded a
 *    `lane_override` — the fold's own cohort rule — keyed on
 *    (`lane_hint`, `lane`) exactly as foldClaimMoveOutcomes keys its
 *    cells, nulls included: an override reason without a recorded
 *    hint still joins its (null → lane) cell, and work whose claim
 *    ran on its hint joins no cell at all. `market_matched`/
 *    `market_diverged` are quoted as recorded counts in the prompt —
 *    coverage tallies, never rates this feed scores.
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
 *  - Dedup is downstream: the item id hashes the (pair, signal)
 *    identity — never counts, rates, job ids or timestamps — so a
 *    refresh re-derives the same id while the cell stays material, a
 *    recovered cell simply stops re-adding, and quoted tallies never
 *    spawn twin items.
 *  - Each prompt also quotes up to CLAIM_MOVE_MAX_EXAMPLES recorded
 *    adverse job_id values for its signal — foldClaimMoveJobExamples
 *    names the same outcomes the tallies count (`empty === true` for
 *    the no-diff cell, `merged === true` with `reverted === true` for
 *    the reverted cell) under the same prompt-safe id shape the
 *    sibling job-id quoting feeds apply. The pointers are recorded
 *    job_ids only — a session greps the jobs ledger straight to each
 *    one's claim, launch, finish and publish rows instead of
 *    re-scanning the retained tail; counts are unchanged and unknown
 *    stays unknown.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the claim-row
 *    provenance and the reproduce command are named, degraded side
 *    ledgers are called out, the cell's nested reason mix and
 *    market-fidelity counts are quoted verbatim, and the brief names
 *    the usual no-change escape.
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
  foldClaimMoveOutcomes,
  type ClaimMoveOutcomeTally,
} from '../router/claim-move-outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

export {
  CLAIM_MOVE_OUTCOMES_MAX_CELLS,
  foldClaimMoveOutcomes,
  type ClaimMoveOutcomeTally,
} from '../router/claim-move-outcomes.js';

/** Items one call may emit; move cells are bounded by the pair vocabulary's diversity. */
export const CLAIM_MOVE_BACKLOG_MAX_ITEMS = 8;
const CLAIM_MOVE_ITEM_HARD_MAX = 25;
/**
 * No-diff bar: a move cell emits the empty-finish item only with at
 * least this many recorded finish verdicts, at least
 * CLAIM_MOVE_MIN_EMPTY of them `empty === true`, and empties at least
 * half of the known verdicts — recurring AND predominant, so a single
 * bad dispatch or a mostly-healthy move never queues a session.
 */
export const CLAIM_MOVE_EMPTY_MIN_KNOWN = 4;
export const CLAIM_MOVE_MIN_EMPTY = 3;
/**
 * Reverted-merge bar: a move cell emits the reverted item only with
 * at least this many resolved merge verdicts, at least
 * CLAIM_MOVE_MIN_REVERTED standing reverts, and reverts covering at
 * least a third of resolved — recurring AND material, so ordinary
 * attrition on a high-volume move never queues a session.
 */
export const CLAIM_MOVE_MIN_RESOLVED = 6;
export const CLAIM_MOVE_MIN_REVERTED = 2;
/**
 * Adverse job ids quoted per (pair, signal) — recorded pointers the
 * prompt hands the session so it can grep <runs>/metrics/jobs.jsonl
 * straight to each adverse job's claim, launch, finish and publish
 * rows instead of re-scanning the retained tail for candidates.
 * First-seen order; more adverse jobs than this still count in the
 * cell tallies, only the named examples cap.
 */
export const CLAIM_MOVE_MAX_EXAMPLES = 3;
/**
 * Job ids are quoted verbatim into the agent-facing prompt, so only the
 * bounded identifier shape the sibling job-id quoting feeds apply
 * (disk-guard-backlog's SAFE_JOB_ID, test-supply-derive-backlog's,
 * batch-area-backlog's) may become a pointer — a ledger row carrying
 * anything else still counts in the tallies, it just is never named.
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

export interface ClaimMoveSignals {
  /** Recurring no-diff finishes: enough known verdicts, enough empties, empties the majority. */
  empty: boolean;
  /** Recurring reverted merges: enough resolved verdicts, enough reverts, reverts a material share. */
  reverted: boolean;
}

/** Pure: which adverse signals a cell's recorded tallies cross. */
export function claimMoveSignals(cell: ClaimMoveOutcomeTally): ClaimMoveSignals {
  return {
    empty: cell.empty_known >= CLAIM_MOVE_EMPTY_MIN_KNOWN
      && cell.empty >= CLAIM_MOVE_MIN_EMPTY
      && cell.empty * 2 >= cell.empty_known,
    reverted: cell.resolved >= CLAIM_MOVE_MIN_RESOLVED
      && cell.reverted >= CLAIM_MOVE_MIN_REVERTED
      && cell.reverted * 3 >= cell.resolved,
  };
}

// ---------------------------------------------------------------------------
// Adverse job-id pointers — recorded examples each prompt quotes
// ---------------------------------------------------------------------------

/** The recorded job_id pointers one move cell's prompts quote, split by signal. */
export interface ClaimMoveJobExamples {
  /** job_ids of this pair's recorded no-diff finish outcomes (`empty === true`), first-seen order, capped. */
  empty: string[];
  /** job_ids of this pair's recorded merged-then-reverted outcomes (`merged === true` with `reverted === true`), first-seen order, capped. */
  reverted: string[];
}

/**
 * The cell key the examples map and the item lookup share — the same
 * (`lane_hint`, `lane`) serialization foldClaimMoveOutcomes keys its
 * cells on (`\u0000`-joined, null halves as the empty string), so a
 * tally cell and its recorded pointers can never drift onto different
 * pairs.
 */
function pairKey(laneHint: string | null, lane: string | null): string {
  return `${laneHint ?? ''}\u0000${lane ?? ''}`;
}

/**
 * Pure: collect the recorded adverse job_ids per (lane_hint → lane)
 * pair the prompts quote as pointers — the same outcomes the cell
 * tallies count, named so the session reaches each one's ledger rows
 * directly. An outcome joins a list only when its newest claim
 * recorded a lane override (the fold's own cohort rule), only under
 * the signal's own recorded predicate (`empty === true` for the
 * no-diff cell, `merged === true && reverted === true` for the
 * reverted cell), only when its job_id fits the prompt-safe shape,
 * and only until the per-signal cap — a malformed or repeated id
 * still counts in the tallies, it is just never named. Pairs with no
 * adverse outcome record no entry; on-hint claims join no list, the
 * same exclusion the cell fold applies.
 */
export function foldClaimMoveJobExamples(
  outcomes: readonly RouterOutcome[],
): Map<string, ClaimMoveJobExamples> {
  const byPair = new Map<string, ClaimMoveJobExamples>();
  const push = (list: string[], jobId: string): void => {
    if (list.length < CLAIM_MOVE_MAX_EXAMPLES && SAFE_JOB_ID.test(jobId) && !list.includes(jobId)) {
      list.push(jobId);
    }
  };
  for (const o of outcomes) {
    if (o.lane_override === null) continue;
    const isEmpty = o.empty === true;
    const isReverted = o.merged === true && o.reverted === true;
    if (!isEmpty && !isReverted) continue;
    const key = pairKey(o.lane_hint, o.lane);
    let ex = byPair.get(key);
    if (ex === undefined) {
      ex = { empty: [], reverted: [] };
      byPair.set(key, ex);
    }
    if (isEmpty) push(ex.empty, o.job_id);
    if (isReverted) push(ex.reverted, o.job_id);
  }
  return byPair;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the move cohort\'s recorded verdicts recovered on their own (a since-fixed market rule, a since-restored hinted lane, a since-merged prerequisite the work depended on), the adverse rows trace to a one-off incident the fleet already absorbed, the cause is owner-side state this repo does not own (lane capacity, quota, host health), or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. The newest claim/batch_claim row\'s recorded lane_hint (the lane the launch left), lane_override (the recorded move reason — the work market\'s resource_fit / unknown_preference / preferred_lane_fallback chooser verdicts or batch_session) and lane (the lane the job actually ran) stand together under the newest-claim-stands rule: a later on-hint claim clears the pair. foldClaimMoveOutcomes (src/core/router/claim-move-outcomes.ts) keys one cell per recorded (lane_hint → lane) pair — merged/reverted join from the merge-events, reward-signal, authority and revert-outcomes ledgers, empty from the finish row\'s recorded no-diff verdict, market_matched/market_diverged from the market\'s newest recorded route_decision pair.';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns the claim_moves block — one cell per recorded (lane_hint → lane) pair with jobs, resolved, held, reverted, merge_rate, ci_first_pass, cost_usd, wall_s, empty, the nested reasons tally and the market_matched/market_diverged counts — plus the per-job lane_hint=/lane_override= labels; group the records by (lane_hint, lane) and tally each pair\'s recorded verdicts, every rate over its own recorded denominator, unknown staying unknown.';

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

/** The recorded (lane_hint → lane) pair as prompt text — null halves named as unrecorded, never guessed. */
function pairText(hint: string | null, lane: string | null): string {
  const h = hint === null ? 'no recorded hint' : scrubSecrets(hint).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 80);
  const l = lane === null ? 'no recorded lane' : scrubSecrets(lane).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 80);
  return `${h === '' ? 'no recorded hint' : h} → ${l === '' ? 'no recorded lane' : l}`;
}

/** The cell's recorded tallies in one compact line every prompt quotes — denominators named, unknowns never zero-filled. */
function talliesText(cell: ClaimMoveOutcomeTally): string {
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
    `market_matched=${cell.market_matched}`,
    `market_diverged=${cell.market_diverged}`,
  ];
  if (cell.reasons.length > 0) {
    parts.push(`reasons=${cell.reasons.map((r) => `${r.reason}:${r.jobs}`).join(',')}`);
  }
  return parts.join(' ');
}

/**
 * The recorded adverse job ids as prompt pointers — each names a
 * job_id in the same jobs ledger, so the session greps straight to
 * that job's claim, launch, finish and publish rows instead of
 * re-scanning the retained tail. Empty when the fold recorded none,
 * never a guessed pointer.
 */
function examplesText(examples: readonly string[]): string {
  if (examples.length === 0) return '';
  return ` Recorded adverse job ids: ${examples.join(', ')} — each is a job_id in the same jobs ledger; grep metrics/jobs.jsonl for one to reach that job's claim, launch, finish and publish rows.`;
}

function emptyPrompt(cell: ClaimMoveOutcomeTally, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): string {
  const pair = pairText(cell.lane_hint, cell.lane);
  const lead = `Claims recorded moving ${pair} keep finishing with no diff — ${cell.empty} recorded no-diff finish(es) across ${cell.empty_known} recorded finish verdict(s) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The empty finishes are evidence, not the defect — what is in scope is why this recorded lane move keeps yielding nothing: capacity pressure herding unfinishable work onto the moved-to lane, hints the market cannot honor so claims improvise the same doomed pair, work classes or prompt shapes the moved-to lane systematically empties on, or queue starvation pushing marginal jobs through a lane that cannot finish them. Check whether the pair's empties cluster on particular work_class labels, tiers or job families and whether the market's own recorded decisions for the same requests agree (the cell's market_matched/market_diverged counts say how often the launch followed the market's move versus improvised one) before changing anything; the dispatch and market machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for the ${pair} move cohort: ${talliesText(cell)}.${examplesText(examples)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function revertedPrompt(cell: ClaimMoveOutcomeTally, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): string {
  const pair = pairText(cell.lane_hint, cell.lane);
  const lead = `Merges from claims recorded moving ${pair} keep coming back reverted — ${cell.reverted} standing reverts across ${cell.resolved} resolved merge verdict(s) inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = `The reverts are evidence, not the defect — what is in scope is why this recorded lane move does not hold: a lane whose merges keep getting reverted (flaky or over-strict area tests, edits that conflict with concurrent merges, work the lane lands just well enough to ship and not well enough to stay), task shapes the moved-to lane handles at the edge of its ability, or hints the market keeps overriding onto a lane the work does not fit. Check whether the pair's reverts cluster on particular work_class labels, tiers or job families and whether the market's own recorded decisions for the same requests agree before changing anything; the dispatch, merge and revert machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for the ${pair} move cohort: ${talliesText(cell)}.${examplesText(examples)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function pairIdPart(hint: string | null, lane: string | null): string {
  return JSON.stringify([hint, lane]);
}

function emptyItem(cell: ClaimMoveOutcomeTally, repo: string, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): CloudBacklogItem {
  const title = `Claims recorded moving ${pairText(cell.lane_hint, cell.lane)} keep finishing with no diff`;
  const id = `claim-move-empty-${sha(`claim-move:${pairIdPart(cell.lane_hint, cell.lane)}:empty`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: emptyPrompt(cell, read, partial, examples),
    area: 'claim-move-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function revertedItem(cell: ClaimMoveOutcomeTally, repo: string, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): CloudBacklogItem {
  const title = `Merges from claims recorded moving ${pairText(cell.lane_hint, cell.lane)} keep coming back reverted`;
  const id = `claim-move-reverted-${sha(`claim-move:${pairIdPart(cell.lane_hint, cell.lane)}:reverted`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: revertedPrompt(cell, read, partial, examples),
    area: 'claim-move-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface ClaimMoveBacklogOptions {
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
  /** Most items one call emits (default CLAIM_MOVE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for move cells whose recorded claim-side lane moves
 * cross an adverse bar — recurring no-diff finishes or recurring
 * reverted merges. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function claimMoveBacklogItems(opts: ClaimMoveBacklogOptions): Promise<CloudBacklogItem[]> {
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
    const cells = foldClaimMoveOutcomes(read.outcomes);
    // A truncated tail or degraded side ledger can only hide rows — the
    // counts are recorded floors, so prompts say so.
    const partial = read.truncated
      || read.spend_state !== 'read' || read.market_state !== 'read'
      || read.empty_tag_state !== 'read' || read.merge_events_state !== 'read'
      || read.revert_ledger_state !== 'read' || read.reward_state !== 'read'
      || read.launch_cost_state !== 'read' || read.cross_review_state !== 'read'
      || read.review_signal_state !== 'read';
    const limit = Math.max(1, Math.min(opts.limit ?? CLAIM_MOVE_BACKLOG_MAX_ITEMS, CLAIM_MOVE_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    // The same retained outcomes, folded a second time for the recorded
    // adverse job ids each qualifying cell's prompt quotes as pointers.
    const examplesByPair = foldClaimMoveJobExamples(read.outcomes);
    for (const cell of cells) {
      const signals = claimMoveSignals(cell);
      const examples = examplesByPair.get(pairKey(cell.lane_hint, cell.lane));
      if (signals.empty) items.push(emptyItem(cell, repo, read, partial, examples?.empty ?? []));
      if (signals.reverted) items.push(revertedItem(cell, repo, read, partial, examples?.reverted ?? []));
      if (items.length >= limit) break;
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
