/**
 * Task-attempt churn evidence → self-improvement backlog items.
 *
 * contrib/mac/dispatchd.py's claim_identity spreads
 * launch_precheck's attempt identity onto every job's `claim` row
 * and the empty gate's `skipped_empty` declines: `task_hash` is the
 * sha256 of the normalized task text alone — job id, scheduling
 * attrs, case and whitespace excluded — so a re-cut under a new job
 * id, a re-route to another lane or a retry on a newer base all keep
 * the same identity (the same key the empty gate's
 * task_empty_repeat_24h count uses). src/core/router/outcomes.ts
 * folds those receipts onto each router.outcome.v1 record as
 * `task_hash`/`prompt_hash`/`base_sha`/`rebase_hash` under the
 * newest-recognized-wins rule, so the fleet's own statement of WHICH
 * TASK TEXT each attempt worked finally reaches the outcome fold.
 *
 * Until now nothing consumed it: the per-job tallies answer "how did
 * THIS job end" but no fold ever grouped attempts by the task they
 * were attempting, so "which tasks keep consuming dispatch attempts
 * without ever shipping — and is that legitimate hard work or
 * machinery churn (re-cut minting fresh ids for the same spec,
 * lanes repeatedly failing the same prompt, an ambiguous or
 * prerequisite-blocked task)" stayed unanswerable as recorded
 * evidence.
 *
 * This feed folds the retained outcome window into one cell per
 * recorded `task_hash` (foldTaskChurnOutcomes) and emits an item for
 * each cell whose attempt history crosses an adverse bar:
 *
 *  - Unresolved churn. A task attempted TASK_CHURN_MIN_ATTEMPTS or
 *    more times whose attempts reached TASK_CHURN_MIN_DECIDED or more
 *    recorded verdicts (a merge resolution either way, a skip-gate
 *    decline, a keep-queued deferral, a terminal no-op, a measured
 *    finish or a member task_outcome word) while no attempt ever
 *    produced a merge — held or reverted. The task keeps cycling
 *    through the machinery and nothing lands: the spec may be
 *    genuinely hard, or re-cuts/recuts may be minting fresh job ids
 *    that lose the context earlier attempts built, or every lane may
 *    be failing the same prompt for a shared cause.
 *
 *  - Revert churn. A task whose recorded merges keep coming back
 *    reverted — TASK_CHURN_MIN_REVERTED or more standing reverts and
 *    no held merge. The work reaches master and does not hold:
 *    prompts producing subtly-wrong changes, tasks whose scope
 *    collides with concurrent merges, or specs no review can verify.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a cell.
 *  - `task_hash` is the recorded claim-side receipt only. An outcome
 *    joins a cell when `task_hash` is non-null — the standing claim's
 *    or empty-gate decline's usable 64-hex digest; jobs claimed only
 *    through a batch session (`batch_claim`/`task_outcome` rows carry
 *    no identity spread) and rows from non-dispatchd dialects record
 *    none and join no cell — a recorded floor, never a guessed
 *    grouping. The digest names normalized task text, not a repo:
 *    the same task text queued for two repos shares one cell, so
 *    `repos_known` reports the recorded spread rather than assuming
 *    one target.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded; `held` follows the weight
 *    fold's convention (`merged === true` with `reverted !== true`),
 *    a merge recorded as reverted counts in `reverted`, never as
 *    held; every `*_rate` and `*_mean` stays null when its own
 *    denominator recorded nothing — never zero-filled. `open`
 *    attempts — outcomes carrying no recorded verdict at all — are
 *    counted and reported but satisfy no bar on their own.
 *  - Recurring means the recorded bars above, nothing looser: a thin
 *    attempt history, a sub-bar revert count or one lucky merge
 *    never queues work, and a truncated tail read marks every quoted
 *    count a recorded floor, not a total.
 *  - Fleet machinery only: the ledgers describe this install's
 *    dispatch and merge record and carry no repository column of
 *    their own, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the (signal, task_hash)
 *    identity — never counts, rates or timestamps — so a refresh
 *    re-derives the same id while the signal holds, a resolved or
 *    recovered task simply stops re-adding, and quoted tallies never
 *    spawn twin items.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the job ids and
 *    ledger path are named so the session can reproduce the fold,
 *    degraded side ledgers are called out, and the brief names the
 *    usual no-change escape.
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

/** Items one call may emit; adverse cells sort deepest-churn first. */
export const TASK_CHURN_BACKLOG_MAX_ITEMS = 8;
const TASK_CHURN_ITEM_HARD_MAX = 12;
/**
 * Unresolved-churn bar: at least this many recorded attempts of one
 * task_hash inside the retained window, at least TASK_CHURN_MIN_DECIDED
 * of them carrying a recorded verdict, and no attempt ever producing
 * a merge (held or reverted).
 */
export const TASK_CHURN_MIN_ATTEMPTS = 4;
export const TASK_CHURN_MIN_DECIDED = 3;
/** Revert-churn bar: at least this many standing reverts of one task_hash with no held merge. */
export const TASK_CHURN_MIN_REVERTED = 2;
/** Job ids quoted per cell in prompts; attempts beyond the list are counted, not named. */
const MAX_CELL_JOBS = 8;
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
// Fold — one cell per recorded task_hash over the retained outcome window
// ---------------------------------------------------------------------------

export interface TaskChurnCell {
  /** The recorded task identity — launch_precheck.task_hash's 64-hex digest of the normalized task text. */
  task_hash: string;
  /** Outcomes in the retained window carrying this task_hash — one per job id that claimed or was declined under the identity. */
  attempts: number;
  /** Of those, attempts carrying at least one recorded verdict (merge resolution, skip/defer/noop launch verdict, measured finish, failure classification or member word). */
  decided: number;
  /** attempts - decided: outcomes with no recorded verdict — in-flight or evidence-free attempts. */
  open: number;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** Of those, merges resolved as closed-unmerged (`merged === false`). */
  closed: number;
  /** Of those, the skip gate's recorded launch decline (`skipped === true`). */
  skipped: number;
  /** Of those, the fleet's recorded keep-queued verdict (`deferred === true`). */
  deferred: number;
  /** Of those, the fleet's recorded terminal no-op verdict (`noop === true`). */
  noop: number;
  /** Of those, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
  /** Of those, outcomes with a recorded CI first-pass verdict. */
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
  /** Distinct recorded lane labels the attempts carried — re-routes across lanes share one task_hash. */
  lanes_known: number;
  /** Distinct recorded repo labels — task_hash names task text alone, so one cell can span repos. */
  repos_known: number;
  /** Distinct recorded base_sha values — the upstream bases the attempts were computed against. */
  bases_known: number;
  /** Up to MAX_CELL_JOBS job ids the attempts ran under — the evidence pointers a session replays. */
  jobs: string[];
}

interface ChurnCell {
  task_hash: string;
  attempts: number;
  decided: number;
  resolved: number;
  held: number;
  reverted: number;
  closed: number;
  skipped: number;
  deferred: number;
  noop: number;
  emptyKnown: number;
  empty: number;
  ciKnown: number;
  ciPass: number;
  costKnown: number;
  costSum: number;
  wallKnown: number;
  wallSum: number;
  lanes: Set<string>;
  repos: Set<string>;
  bases: Set<string>;
  jobs: string[];
}

const emptyCell = (task_hash: string): ChurnCell => ({
  task_hash, attempts: 0, decided: 0,
  resolved: 0, held: 0, reverted: 0, closed: 0,
  skipped: 0, deferred: 0, noop: 0,
  emptyKnown: 0, empty: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  lanes: new Set<string>(), repos: new Set<string>(), bases: new Set<string>(),
  jobs: [],
});

const tally = (c: ChurnCell): TaskChurnCell => ({
  task_hash: c.task_hash,
  attempts: c.attempts,
  decided: c.decided,
  open: c.attempts - c.decided,
  resolved: c.resolved,
  held: c.held,
  reverted: c.reverted,
  closed: c.closed,
  skipped: c.skipped,
  deferred: c.deferred,
  noop: c.noop,
  empty_known: c.emptyKnown,
  empty: c.empty,
  empty_rate: c.emptyKnown === 0 ? null : round6(c.empty / c.emptyKnown),
  ci_first_pass_known: c.ciKnown,
  ci_first_pass_rate: c.ciKnown === 0 ? null : round6(c.ciPass / c.ciKnown),
  cost_known: c.costKnown,
  cost_usd_mean: c.costKnown === 0 ? null : round6(c.costSum / c.costKnown),
  wall_known: c.wallKnown,
  wall_s_mean: c.wallKnown === 0 ? null : round6(c.wallSum / c.wallKnown),
  lanes_known: c.lanes.size,
  repos_known: c.repos.size,
  bases_known: c.bases.size,
  jobs: c.jobs,
});

/**
 * An attempt reached a recorded verdict when any terminal or
 * launch-decision evidence stands: a merge resolution either way,
 * the skip gate's decline, the fleet's keep-queued or terminal
 * no-op verdicts, a measured finish (empty or exit status), a
 * failure classification or a member's task_outcome word. An
 * outcome carrying none of these is open — in-flight or
 * evidence-free — and satisfies no churn bar on its own.
 */
const attemptDecided = (o: RouterOutcome): boolean =>
  o.merged !== null
  || o.skipped === true || o.deferred === true || o.noop === true
  || o.empty !== null || o.exit_code !== null || o.failure_class !== null
  || o.task_outcome !== null;

const foldCell = (c: ChurnCell, o: RouterOutcome): void => {
  c.attempts += 1;
  if (attemptDecided(o)) c.decided += 1;
  if (o.lane !== null) c.lanes.add(o.lane);
  if (o.repo !== null) c.repos.add(o.repo);
  if (o.base_sha !== null) c.bases.add(o.base_sha);
  if (c.jobs.length < MAX_CELL_JOBS) c.jobs.push(o.job_id);
  if (o.merged !== null) {
    c.resolved += 1;
    if (o.merged) {
      if (o.reverted === true) c.reverted += 1;
      else c.held += 1;
    } else {
      c.closed += 1;
    }
  }
  if (o.skipped === true) c.skipped += 1;
  if (o.deferred === true) c.deferred += 1;
  if (o.noop === true) c.noop += 1;
  if (o.empty !== null) { c.emptyKnown += 1; if (o.empty) c.empty += 1; }
  if (o.ci_first_pass !== null) { c.ciKnown += 1; if (o.ci_first_pass) c.ciPass += 1; }
  if (o.cost_usd !== null) { c.costKnown += 1; c.costSum += o.cost_usd; }
  if (o.wall_s !== null) { c.wallKnown += 1; c.wallSum += o.wall_s; }
};

/**
 * Pure: group an outcome set by its recorded `task_hash` and tally
 * each task's attempt history — the retained jobs-ledger window
 * `readRouterOutcomes` folds. Cells sort by attempts descending
 * then task_hash so the deepest churn leads; every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldTaskChurnOutcomes(outcomes: readonly RouterOutcome[]): TaskChurnCell[] {
  const cells = new Map<string, ChurnCell>();
  for (const o of outcomes) {
    if (o.task_hash === null) continue;
    let cell = cells.get(o.task_hash);
    if (cell === undefined) {
      cell = emptyCell(o.task_hash);
      cells.set(o.task_hash, cell);
    }
    foldCell(cell, o);
  }
  return [...cells.values()]
    .map(tally)
    .sort((a, b) => b.attempts - a.attempts || (a.task_hash < b.task_hash ? -1 : a.task_hash > b.task_hash ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Signal bars — the recorded-evidence thresholds each cell must cross
// ---------------------------------------------------------------------------

export type TaskChurnSignal = 'unresolved' | 'reverted';

/** Pure: which adverse signal a cell's recorded attempt history crosses — at most one, the bars are mutually exclusive. */
export function taskChurnSignals(cell: TaskChurnCell): TaskChurnSignal[] {
  const signals: TaskChurnSignal[] = [];
  if (cell.attempts >= TASK_CHURN_MIN_ATTEMPTS
    && cell.decided >= TASK_CHURN_MIN_DECIDED
    && cell.held === 0 && cell.reverted === 0) {
    signals.push('unresolved');
  }
  if (cell.reverted >= TASK_CHURN_MIN_REVERTED && cell.held === 0) {
    signals.push('reverted');
  }
  return signals;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the task\'s recorded attempts resolved on their own (a since-merged prerequisite, a since-fixed prompt or lane, a since-tightened spec the next attempt satisfied), the adverse rows trace to a one-off incident the fleet already absorbed, the task was legitimately hard and the retries were the right call, the cause is owner-side state this repo does not own, or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. contrib/mac/dispatchd.py\'s claim_identity spreads launch_precheck\'s attempt identity onto `claim` rows and the empty gate\'s `skipped_empty` declines: `task_hash` is the sha256 of the normalized task text alone — job id, scheduling attrs, case and whitespace excluded — so re-cuts under new job ids, re-routes across lanes and retries on newer bases share one identity (the same key the empty gate\'s task_empty_repeat_24h count uses); `prompt_hash`/`base_sha`/`rebase_hash` ride the same receipts. The fold keeps the newest recognized value per field: jobs claimed only through a batch session (`batch_claim`/`task_outcome` rows carry no identity spread) and non-dispatchd dialects record none and join no cell — a recorded floor, never a guessed grouping. `merged`/`reverted` are the standing merge and revert verdicts joined from the merge-events, reward-signal, authority and revert-outcomes ledgers; `skipped`/`deferred`/`noop` are the fleet\'s recorded launch-decline, keep-queued and terminal no-op verdicts; `empty`/`exit_code`/`failure_class`/`task_outcome` are the attempt\'s recorded finish verdicts.';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns one router.outcome.v1 record per job carrying the `task_hash` field; group the records by `task_hash` and tally attempts (records per hash), decided (any recorded verdict), resolved (merged non-null), held (merged true, reverted not true), reverted (merged true, reverted true), closed (merged false), the recorded skip/defer/noop/empty verdicts and the cost/wall means — every rate over its own recorded denominator, unknown staying unknown.';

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
function talliesText(cell: TaskChurnCell): string {
  const parts = [
    `attempts=${cell.attempts}`,
    `decided=${cell.decided}`,
    `open=${cell.open}`,
    `resolved=${cell.resolved}`,
    `held=${cell.held}`,
    `reverted=${cell.reverted}`,
    `closed=${cell.closed}`,
    `skipped=${cell.skipped}`,
    `deferred=${cell.deferred}`,
    `noop=${cell.noop}`,
    rateText(cell.ci_first_pass_rate, cell.ci_first_pass_known, 'ci_first_pass'),
    cell.cost_usd_mean === null ? 'cost_usd=unknown' : `cost_usd=${round(cell.cost_usd_mean)}(${cell.cost_known} known)`,
    cell.wall_s_mean === null ? 'wall_s=unknown' : `wall_s=${round(cell.wall_s_mean)}(${cell.wall_known} known)`,
    rateText(cell.empty_rate, cell.empty_known, 'empty'),
    `lanes=${cell.lanes_known}`,
    `repos=${cell.repos_known}`,
    `bases=${cell.bases_known}`,
  ];
  if (cell.empty_known > 0) parts.push(`empty_diffs=${cell.empty}`);
  return parts.join(' ');
}

/** The recorded job ids the attempts ran under — bounded evidence pointers, scrubbed like every ledger-derived string. */
function jobsText(cell: TaskChurnCell): string {
  const shown = cell.jobs.map(j => scrubSecrets(j).replace(/[\r\n\t]+/g, ' ').trim()).filter(j => j !== '');
  const more = cell.attempts - shown.length;
  return shown.length === 0 ? 'no job ids recorded'
    : `jobs: ${shown.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

function compositionText(cell: TaskChurnCell): string {
  return ` The attempts span ${cell.lanes_known} recorded lane(s), ${cell.repos_known} repo(s) and ${cell.bases_known} base commit(s) — task_hash names the task text alone, so a re-route, a re-cut or a same-text task queued for another repo all land in this one cell.`;
}

function unresolvedPrompt(cell: TaskChurnCell, read: RouterOutcomeRead, partial: boolean): string {
  const lead = `One task keeps being re-attempted without ever landing a merge — ${cell.attempts} recorded attempts of task_hash ${cell.task_hash.slice(0, 12)} inside the retained outcome window, ${cell.decided} of them reaching a recorded verdict and none producing a held or reverted merge, the self-improvement work this backlog exists for.`;
  const scope = `The churn is evidence, not the defect — what is in scope is why this task text keeps consuming attempts: a spec that is genuinely hard and deserves its retries, a re-cut or recut path minting fresh job ids that lose the context earlier attempts built (task_hash exists precisely to join those), every lane failing the same prompt for a shared cause (check the lanes and failure_class/empty verdicts the attempts recorded), a prerequisite the task depends on that never lands, or an ambiguous ready line that keeps being re-queued. Check whether the attempts cluster on particular lanes, repos, base commits or job families before changing anything; the dispatch and precheck machinery is contrib/mac pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies — ${talliesText(cell)}. ${jobsText(cell)}.${compositionText(cell)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function revertedPrompt(cell: TaskChurnCell, read: RouterOutcomeRead, partial: boolean): string {
  const lead = `One task keeps landing merges that come back reverted — ${cell.reverted} standing reverts across ${cell.attempts} recorded attempts of task_hash ${cell.task_hash.slice(0, 12)} inside the retained outcome window with no held merge surviving, the self-improvement work this backlog exists for.`;
  const scope = `The reverts are evidence, not the defect — what is in scope is why this task's merged work does not hold: prompts producing subtly-wrong changes the revert pass keeps catching, a task whose scope collides with concurrent merges landing in the same files, ready lines whose acceptance criteria no review can verify, or a spec that keeps being re-cut into shapes that merge but cannot survive. Check whether the reverted attempts share lanes, repos, base commits or job families and whether the standing reverts name common files or themes before changing anything; the merge and revert machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies — ${talliesText(cell)}. ${jobsText(cell)}.${compositionText(cell)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function churnItem(cell: TaskChurnCell, signal: TaskChurnSignal, repo: string, read: RouterOutcomeRead, partial: boolean): CloudBacklogItem {
  const prefix = cell.task_hash.slice(0, 12);
  const title = signal === 'unresolved'
    ? `Task ${prefix} keeps being re-attempted without landing a merge`
    : `Task ${prefix} keeps landing merges that get reverted`;
  const id = `task-churn-${signal}-${sha(`task-churn:${signal}:${cell.task_hash}`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: signal === 'unresolved' ? unresolvedPrompt(cell, read, partial) : revertedPrompt(cell, read, partial),
    area: 'task-churn-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface TaskChurnBacklogOptions {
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
  /** Most items one call emits (default TASK_CHURN_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for task_hash cells whose recorded attempt history
 * crosses an adverse bar — deep unresolved churn or recurring
 * reverted merges. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function taskChurnBacklogItems(opts: TaskChurnBacklogOptions): Promise<CloudBacklogItem[]> {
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
    const cells = foldTaskChurnOutcomes(read.outcomes);
    // A truncated tail or degraded side ledger can only hide rows — the
    // counts are recorded floors, so prompts say so.
    const partial = read.truncated
      || read.spend_state !== 'read' || read.market_state !== 'read'
      || read.empty_tag_state !== 'read' || read.merge_events_state !== 'read'
      || read.revert_ledger_state !== 'read' || read.reward_state !== 'read'
      || read.launch_cost_state !== 'read' || read.cross_review_state !== 'read'
      || read.review_signal_state !== 'read';
    const limit = Math.max(1, Math.min(opts.limit ?? TASK_CHURN_BACKLOG_MAX_ITEMS, TASK_CHURN_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    for (const cell of cells) {
      for (const signal of taskChurnSignals(cell)) {
        items.push(churnItem(cell, signal, repo, read, partial));
        if (items.length >= limit) return items.slice(0, limit);
      }
    }
    return items;
  } catch {
    return [];
  }
}
