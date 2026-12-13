/**
 * Cover-link outcome evidence → self-improvement backlog items.
 *
 * Two standing verdicts on a router outcome carry a recorded
 * covering job — the job id of the attempt the fleet says already
 * covers the work: the keep-queued hold's `defer_repeat_of`
 * (dispatchd's `dispatch_deferred` duplicate-request owner and
 * `recut_admission`'s in-flight prior attempt) and the terminal
 * no-op's `noop_repeat_of` (the recut verdict's cited prior
 * attempt). src/core/router/outcomes.ts keeps each triple —
 * `deferred`/`defer_reason`/`defer_repeat_of` and
 * `noop`/`noop_reason`/`noop_repeat_of` — under the same
 * newest-verdict-stands rule every other launch-decision label
 * follows, and foldCoverOutcomes
 * (src/core/router/cover-outcomes.ts) rolls the retained window
 * into per-(kind, reason) cells: links, self_links, the cell's
 * distinct non-self covers, and each known cover's standing merge
 * verdict — cover_held, cover_reverted, cover_closed, cover_open —
 * with cover_absent the covers whose rows aged out, unknown staying
 * unknown.
 *
 * Until now the `covers` block was the fold's only consumer: `phm
 * router outcomes` prints it, the `defers` block counts
 * `defer_repeat_of` non-null as a coverage figure and the pending
 * no-op fold counts `noop_repeat_of` the same way — every surface
 * counts that a cover was recorded, never what the cover did. The
 * dedupe-precision question the receipts exist for — of the
 * covering attempts the fleet's holds and no-op retirements cite,
 * per recorded reason, how many recorded a held merge versus how
 * many closed unmerged or came back reverted — stayed a report
 * someone had to run and read. This feed is that rollup's backlog
 * voice: a cell whose cited covers keep dying is the fleet's
 * dedupe machinery holding or retiring work on the strength of
 * covers that do not deliver.
 *
 * This feed folds the retained outcome window per recorded
 * (kind, reason) cover-link cell and emits an item for each cell
 * whose resolved covers cross an adverse bar:
 *
 *  - Recurring dead covers. A cited cover is dead when its standing
 *    merge verdict resolved without holding — `merged === false`
 *    (closed unmerged) or `merged === true` with `reverted ===
 *    true` (landed then undone, the weight fold's own held rule
 *    keeping it out of cover_held). A cell where dead covers are
 *    both recurring (>= COVER_MIN_DEAD absolute) and material (>= a
 *    third of cover_resolved, itself >= COVER_MIN_RESOLVED) is the
 *    fleet citing covers that keep failing: under `defer` the held
 *    jobs wait on work that never lands; under `noop` the retired
 *    work is lost with nothing covering it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tail reads across the jobs ledger and its side ledgers; nothing
 *    is written and no network is touched. A missing jobs ledger is
 *    the honest empty source; every other ledger state is an unknown
 *    outcome set — unknown never becomes a cell.
 *  - The cell is the fold's own key, verbatim: (kind, reason) where
 *    kind is `defer` or `noop` and reason is the standing verdict's
 *    recorded `defer_reason`/`noop_reason` label or `unlabeled` —
 *    exactly as foldCoverOutcomes keys its cells, so a tally cell
 *    and its quoted pointers can never drift onto different
 *    cohorts. An outcome joins a cell only when its standing
 *    verdict is recorded true and the cover field is non-null —
 *    precheck parks, admission and restock retirements record no
 *    cover and join no cell.
 *  - 'unknown' never counts. cover_absent covers — rows aged out of
 *    the retained window or never resolved — are unknown, never
 *    dead; cover_open covers have no recorded merge verdict yet;
 *    merged:null outcomes never count toward any cover figure, and
 *    cover_merge_rate stays null when cover_resolved is zero —
 *    never zero-filled. Dead means exactly the fold's own
 *    classification: cover_closed + cover_reverted = cover_resolved
 *    - cover_held.
 *  - Self-links never reach a cover verdict: a link naming the
 *    outcome's own job_id (the `active-attempt` defer) counts in
 *    self_links only — the "cover" is the job itself, so its merge
 *    verdict is the job's own outcome other folds already report.
 *    The examples fold applies the same exclusion.
 *  - Recurring means the recorded bars above, nothing looser: one
 *    dead cover never queues a session, and a truncated tail read
 *    marks every quoted count a recorded floor, not a total.
 *  - Fleet machinery only: the ledgers describe this install's
 *    dispatch and dedupe record and carry no repository column of
 *    their own, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the (kind, reason,
 *    signal) identity — never counts, rates, job ids or timestamps —
 *    so a refresh re-derives the same id while the cell stays
 *    material, a recovered cell simply stops re-adding, and quoted
 *    tallies never spawn twin items.
 *  - Each prompt also quotes up to COVER_MAX_EXAMPLES recorded dead
 *    cover job_id values — foldCoverOutcomeJobExamples names the
 *    same distinct non-self covers the tallies count as dead
 *    (closed unmerged or merged-then-reverted) under the same
 *    prompt-safe id shape the sibling job-id quoting feeds apply.
 *    The pointers are recorded job_ids only — a session greps the
 *    jobs ledger straight to each cover's own rows instead of
 *    re-scanning the retained tail; counts are unchanged and
 *    unknown stays unknown.
 *  - Every emitted prompt keeps the evidence framing: tallies quote
 *    only recorded values with their denominators, the cover-link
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
  foldCoverOutcomes,
  type CoverKind,
  type CoverOutcomeTally,
} from '../router/cover-outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

export {
  COVER_OUTCOMES_MAX_CELLS,
  foldCoverOutcomes,
  type CoverKind,
  type CoverOutcomeTally,
} from '../router/cover-outcomes.js';

/** Items one call may emit; cover cells are bounded by the producers' closed reason vocabulary. */
export const COVER_BACKLOG_MAX_ITEMS = 8;
const COVER_ITEM_HARD_MAX = 25;
/**
 * Dead-cover bar: a cell emits the dead-cover item only with at
 * least this many resolved cover verdicts, at least COVER_MIN_DEAD
 * dead covers among them, and dead covers covering at least a third
 * of resolved — recurring AND material, so ordinary cover attrition
 * on a high-volume reason never queues a session.
 */
export const COVER_MIN_RESOLVED = 6;
export const COVER_MIN_DEAD = 2;
/**
 * Dead cover job ids quoted per cell — recorded pointers the prompt
 * hands the session so it can grep <runs>/metrics/jobs.jsonl
 * straight to each dead cover's own rows instead of re-scanning
 * the retained tail for candidates. First-seen order; more dead
 * covers than this still count in the cell tallies, only the named
 * examples cap.
 */
export const COVER_MAX_EXAMPLES = 3;
/**
 * Job ids are quoted verbatim into the agent-facing prompt, so only
 * the bounded identifier shape the sibling job-id quoting feeds
 * apply (claim-move-backlog's SAFE_JOB_ID, disk-guard-backlog's,
 * batch-area-backlog's) may become a pointer — a ledger row
 * carrying anything else still counts in the tallies, it just is
 * never named.
 */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: cover evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Signal bars — the recorded-evidence thresholds each cell must cross
// ---------------------------------------------------------------------------

export interface CoverOutcomeSignals {
  /** Recurring dead covers: enough resolved verdicts, enough dead covers, dead covers a material share. */
  dead: boolean;
}

/** Pure: which adverse signals a cell's recorded tallies cross. */
export function coverOutcomeSignals(cell: CoverOutcomeTally): CoverOutcomeSignals {
  // Dead covers are exactly the fold's own non-held resolved
  // verdicts: cover_closed + cover_reverted = cover_resolved -
  // cover_held. cover_absent and cover_open are unknown/pending,
  // never dead.
  const dead = cell.cover_resolved - cell.cover_held;
  return {
    dead: cell.cover_resolved >= COVER_MIN_RESOLVED
      && dead >= COVER_MIN_DEAD
      && dead * 3 >= cell.cover_resolved,
  };
}

// ---------------------------------------------------------------------------
// Dead cover job-id pointers — recorded examples each prompt quotes
// ---------------------------------------------------------------------------

/**
 * The cell key the examples map and the item lookup share — the
 * same `kind\nreason` serialization foldCoverOutcomes keys its
 * cells on (reason already resolved to `unlabeled` when the
 * standing verdict recorded none), so a tally cell and its recorded
 * pointers can never drift onto different cohorts.
 */
function cellKey(kind: CoverKind, reason: string): string {
  return `${kind}\n${reason}`;
}

/**
 * Pure: collect the recorded dead cover job_ids per (kind, reason)
 * cell the prompts quote as pointers — the same distinct non-self
 * covers the cell tallies count dead, named so the session reaches
 * each cover's own ledger rows directly. A cover joins a cell's
 * list only when a standing defer/noop verdict cites it (the fold's
 * own cohort rule, self-links excluded the same way), only when the
 * cover's own standing merge verdict inside the same outcome set
 * classifies dead (`merged === false`, or `merged === true` with
 * `reverted === true` — cover_open and absent covers are never
 * named), only when its job_id fits the prompt-safe shape, and only
 * until the per-cell cap — a malformed or repeated id still counts
 * in the tallies, it is just never named. Cells with no dead cover
 * record no entry.
 */
export function foldCoverOutcomeJobExamples(
  outcomes: readonly RouterOutcome[],
): Map<string, string[]> {
  const byId = new Map<string, RouterOutcome>();
  for (const o of outcomes) byId.set(o.job_id, o);
  const dead = (coverId: string): boolean => {
    const cover = byId.get(coverId);
    if (cover === undefined || cover.merged === null) return false;
    return cover.merged === false || cover.reverted === true;
  };
  const byCell = new Map<string, string[]>();
  const push = (kind: CoverKind, reason: string | null, coverId: string, self: string): void => {
    if (coverId === self || !dead(coverId) || !SAFE_JOB_ID.test(coverId)) return;
    const key = cellKey(kind, reason ?? 'unlabeled');
    let list = byCell.get(key);
    if (list === undefined) {
      list = [];
      byCell.set(key, list);
    }
    if (list.length < COVER_MAX_EXAMPLES && !list.includes(coverId)) list.push(coverId);
  };
  for (const o of outcomes) {
    if (o.deferred === true && o.defer_repeat_of !== null) {
      push('defer', o.defer_reason, o.defer_repeat_of, o.job_id);
    }
    if (o.noop === true && o.noop_repeat_of !== null) {
      push('noop', o.noop_reason, o.noop_repeat_of, o.job_id);
    }
  }
  return byCell;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the cited covers\' recorded verdicts recovered on their own (a since-fixed dedupe or recut rule, a since-restored cover path, a since-merged prerequisite the covers depended on), the dead covers trace to a one-off incident the fleet already absorbed, the cause is owner-side state this repo does not own (lane capacity, quota, host health), or the evidence is noise the bars should have refused — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the ledger path and command are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only jobs ledger metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) folded by src/core/router/outcomes.ts into one router.outcome.v1 record per job over the retained tail window. Two standing verdicts carry a recorded covering job — the keep-queued hold\'s defer_repeat_of (dispatchd\'s dispatch_deferred duplicate-request owner and recut_admission\'s in-flight prior attempt) and the terminal no-op\'s noop_repeat_of (the recut verdict\'s cited prior attempt) — each kept with its recorded reason label under the newest-verdict-stands rule. foldCoverOutcomes (src/core/router/cover-outcomes.ts) keys one cell per (kind, reason) pair and classifies each distinct non-self cited cover once by its standing merge verdict inside the same window: cover_held, cover_reverted, cover_closed, cover_open — cover_absent the covers whose rows aged out or never resolved, unknown staying unknown.';

const REPRO = 'Reproduce the fold read-only with `phm router outcomes --json` (or --runs-dir <dir>): it returns the covers block — one cell per (kind, reason) cover-link pair with links, self_links, covers, cover_known, cover_absent, cover_open, cover_closed, cover_held, cover_reverted, cover_resolved and cover_merge_rate — plus the per-job deferred=/defer_reason=/defer_repeat_of= and noop=/noop_reason=/noop_repeat_of= labels; group the records by (kind, reason), dedupe each cell\'s cited covers and classify each cover\'s standing merge verdict, every rate over its own recorded denominator, unknown staying unknown.';

/** Ledger health worth naming in a prompt: a degraded merge-verdict join means the quoted cover tallies are recorded floors. */
function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.merge_events_state !== 'read') parts.push(`the merge-events ledger is ${read.merge_events_state}, so merge-verdict joins are unrecorded — a resolved cover can read open or absent`);
  if (read.reward_state !== 'read') parts.push(`the reward-signal ledger is ${read.reward_state}, so reward-joined merge evidence is unrecorded`);
  if (read.revert_ledger_state !== 'read') parts.push(`the revert-outcomes ledger is ${read.revert_ledger_state}, so scan-detected reverts are unrecorded — a reverted cover can read held`);
  if (read.authority_state !== 'read' && read.authority_state !== 'skipped') parts.push(`the authority ledger is ${read.authority_state}, so authority-joined reverts are unrecorded`);
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}

/** `rate=share(known)` over a recorded rate; 'unknown' when the fold recorded no denominator — never a guessed zero. */
function rateText(rate: number | null, known: number, label: string): string {
  return rate === null ? `${label}=unknown` : `${label}=${rate}(${known} known)`;
}

/** The recorded reason label as prompt text — scrubbed and flattened, never quoted raw across lines. */
function reasonText(reason: string): string {
  const r = scrubSecrets(reason).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 80);
  return r === '' ? 'unlabeled' : r;
}

/** The kind's recorded verdict as prompt text. */
function kindText(kind: CoverKind): string {
  return kind === 'defer' ? 'keep-queued hold' : 'terminal no-op';
}

/** The cell's recorded tallies in one compact line every prompt quotes — denominators named, unknowns never zero-filled. */
function talliesText(cell: CoverOutcomeTally): string {
  return [
    `links=${cell.links}`,
    `self_links=${cell.self_links}`,
    `covers=${cell.covers}`,
    `cover_known=${cell.cover_known}`,
    `cover_absent=${cell.cover_absent}`,
    `cover_open=${cell.cover_open}`,
    `cover_closed=${cell.cover_closed}`,
    `cover_held=${cell.cover_held}`,
    `cover_reverted=${cell.cover_reverted}`,
    `cover_resolved=${cell.cover_resolved}`,
    rateText(cell.cover_merge_rate, cell.cover_resolved, 'cover_merge_rate'),
  ].join(' ');
}

/**
 * The recorded dead cover job ids as prompt pointers — each names a
 * job_id in the same jobs ledger, so the session greps straight to
 * that cover's own rows instead of re-scanning the retained tail.
 * Empty when the fold recorded none, never a guessed pointer.
 */
function examplesText(examples: readonly string[]): string {
  if (examples.length === 0) return '';
  return ` Recorded dead-cover job ids: ${examples.join(', ')} — each is a job_id in the same jobs ledger; grep metrics/jobs.jsonl for one to reach that cover's own claim, launch, finish and publish rows.`;
}

function deadPrompt(cell: CoverOutcomeTally, dead: number, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): string {
  const kind = kindText(cell.kind);
  const reason = reasonText(cell.reason);
  const lead = cell.kind === 'noop'
    ? `Terminal no-op retirements citing '${reason}' covers keep losing their cover — ${dead} of ${cell.cover_resolved} resolved covers closed unmerged or came back reverted inside the retained outcome window, the self-improvement work this backlog exists for.`
    : `Keep-queued holds citing '${reason}' covers keep outliving dead covers — ${dead} of ${cell.cover_resolved} resolved covers closed unmerged or came back reverted inside the retained outcome window, the self-improvement work this backlog exists for.`;
  const scope = cell.kind === 'noop'
    ? `The dead covers are evidence, not the defect — what is in scope is why this recorded ${kind} keeps retiring work whose cited cover does not deliver: the recut verdict's cover citation naming a prior attempt that then closed unmerged or reverted, so the retired work is lost with nothing covering it; no-op reasons whose cited covers are systematically the attempts most likely to fail; or retired jobs that are never reconsidered once their cover dies. Check whether the dead covers cluster on particular lanes, work_class labels or cover ages, and whether a no-op'd job whose cover died is ever re-queued, before changing anything; the dispatch and recut machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE
    : `The dead covers are evidence, not the defect — what is in scope is why this recorded ${kind} keeps citing covers that do not deliver: dispatchd's dedupe holding queued work to a covering attempt that then closes unmerged or reverts, so the held job waits on work that never lands; recut admission deferring to an in-flight prior attempt that dies; or cover citations whose verdicts the window records but the citing job's own retry path never re-checks. Check whether the dead covers cluster on particular lanes, work_class labels or cover ages, and whether a held job whose cover died is ever re-dispatched or waits out its usefulness, before changing anything; the dispatch and dedupe machinery is contrib/mac and fleet pinned ops code — report rather than edit live. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Recorded tallies for the ${kind} '${reason}' cover-link cell: ${talliesText(cell)}.${examplesText(examples)}${partial ? ' (The outcome tail was truncated or a side ledger was degraded, so every count above is a recorded floor, not a total.)' : ''}${coverageText(read)}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function deadItem(cell: CoverOutcomeTally, dead: number, repo: string, read: RouterOutcomeRead, partial: boolean, examples: readonly string[]): CloudBacklogItem {
  const reason = reasonText(cell.reason);
  const title = (cell.kind === 'noop'
    ? `Terminal no-ops citing '${reason}' covers keep losing their cover`
    : `Keep-queued holds citing '${reason}' covers keep outliving dead covers`
  ).slice(0, MAX_TITLE_CHARS);
  const id = `cover-outcome-dead-${sha(`cover-outcome:${JSON.stringify([cell.kind, cell.reason])}:dead`)}`;
  return {
    id,
    title,
    prompt: deadPrompt(cell, dead, read, partial, examples),
    area: 'cover-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface CoverOutcomeBacklogOptions {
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
  /** Most items one call emits (default COVER_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/**
 * Backlog items for cover-link cells whose cited covers keep dying —
 * resolved covers closing unmerged or coming back reverted at a
 * recurring, material share of the cell's resolved verdicts. Total:
 * any read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function coverOutcomeBacklogItems(opts: CoverOutcomeBacklogOptions): Promise<CloudBacklogItem[]> {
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
    const cells = foldCoverOutcomes(read.outcomes);
    // A truncated tail or degraded merge-verdict join can only hide
    // rows or misclassify a cover — the counts are recorded floors, so
    // prompts say so.
    const partial = read.truncated
      || read.merge_events_state !== 'read'
      || read.reward_state !== 'read'
      || read.revert_ledger_state !== 'read'
      || (read.authority_state !== 'read' && read.authority_state !== 'skipped');
    const limit = Math.max(1, Math.min(opts.limit ?? COVER_BACKLOG_MAX_ITEMS, COVER_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    // The same retained outcomes, folded a second time for the recorded
    // dead cover job ids each qualifying cell's prompt quotes as pointers.
    const examplesByCell = foldCoverOutcomeJobExamples(read.outcomes);
    for (const cell of cells) {
      const signals = coverOutcomeSignals(cell);
      if (!signals.dead) continue;
      const dead = cell.cover_resolved - cell.cover_held;
      const examples = examplesByCell.get(cellKey(cell.kind, cell.reason));
      items.push(deadItem(cell, dead, repo, read, partial, examples ?? []));
      if (items.length >= limit) break;
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
