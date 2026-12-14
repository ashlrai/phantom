/**
 * Post-merge observation adverse outcomes → self-improvement backlog items.
 *
 * The daemon's outcome machinery records what happened AFTER a merge: the
 * outcome-watcher and post-merge-stability passes write signed
 * observation-only rows — reverted, regressed and followed-up — to
 * $ASHLR_HOME/fleet/post-merge-observations.jsonl, keyed by merge commit.
 * `buildFleetEvalReport` (the fold `phm fleet eval-report` prints) joins
 * those rows through metrics/jobs.jsonl into per-lane, per-tier,
 * per-lane+tier, per-repo and per-model durability tallies — which parts
 * of the fleet produce work that holds. The fold also joins the two
 * standing post-merge evidence sets every sibling outcome consumer
 * folds: the resolved standing revert union (improve/reverted.ts's
 * revertedPrKeys — the outcome ledger, cloud tasks' revertedBy, the
 * revert-outcomes scan journal, the same post-merge observations and
 * the authority ledger's chain-verified revert:landed rows) and the
 * red-master journal's recorded culprit PRs (metrics/red-master.jsonl,
 * the merge-bisect tail bound) — reverts and regressions the
 * observation passes have not reached yet still count as adverse, the
 * same recall `phm fleet outcomes`, `phm fleet eval-report` and
 * `phm select` already apply. Until now that answer only ever
 * reached the report itself (and the standing merge pass's internal
 * pacing read): a lane whose merges keep coming back reverted, a tier
 * whose diffs keep needing follow-up fixes, or a repository whose
 * merged work keeps regressing never became work. postMergeBacklogItems
 * carries the same fold into discoverBacklog, so `phm improve discover`
 * and the scheduler's autoDiscover queue it exactly like the fleet
 * outcome-learning, nightly retro, policy, local-gate, pass^k, friction,
 * tick-health, cross-review and empty-tag sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read through readLedgerTail's
 *    bounded no-follow tail (ROUTER_OUTCOME_LEDGER_LIMIT — the same bound
 *    the sibling feeders apply), metrics/red-master.jsonl through the
 *    merge-bisect tail bound (MERGE_BISECT_TAIL_BYTES), the observation
 *    ledger through readPostMergeObservations' verified private-file
 *    read, and the standing revert union through each source's own
 *    guarded read; nothing is written and no network is touched.
 *  - Healthy-only evidence bar. A missing or unreadable jobs ledger
 *    yields no items, and a degraded observation read (conflicts,
 *    invalid rows, byte/row limits, io errors) withholds the whole
 *    source — a partial signed ledger under-counts, never invents, but
 *    the sibling convention is that partially corrupt evidence stays
 *    quiet rather than queueing work on a guess. A genuinely absent
 *    observation ledger is a clean empty source: no adverse rows, no
 *    items. The standing joins degrade independently: an unreadable
 *    revert or red-master source contributes no keys of its own and
 *    reports its state in the fold's sources block, never a fabricated
 *    verdict and never a withheld observation channel.
 *  - Recurring means recorded. A group emits only at
 *    POSTMERGE_RECURRING adverse outcomes (reverted + regressed +
 *    followed-up) inside the report window — the fleet's
 *    RECURRING_FAILURES convention applied to realized post-merge
 *    evidence, so one unlucky merge never queues a session.
 *  - Attributed only. Lane, tier, lane+tier and model items group the
 *    report's own attributed cells — 'unattributed' merges carry no
 *    lane, tier or model evidence and never emit, and a lane+tier cell
 *    with an 'unattributed' side is single-dimension evidence the lane
 *    and tier items already carry, so it never emits either. Repo items
 *    match the group name's last path segment against the backlog
 *    target's, the same rule the fleet-outcome-learning source applies,
 *    so adverse evidence on another repository's merges never lands on
 *    this one. Lane, tier, lane+tier and model describe this fleet's
 *    executor machinery, so they emit only for the fleet's own
 *    repository ('phantom'); a repository item emits for whichever
 *    target the fold's repo name matches.
 *  - The fold's own honesty carries through. The report is built with
 *    no gh export, so 'stable' is unreachable and the durability
 *    rate/resolved figures are degenerate (they would read 0% whenever
 *    any adverse row exists) — the standing joins add adverse evidence,
 *    never a stability verdict. Items therefore quote only what the
 *    fold actually measured: merged, reverted, regressed, followed-up,
 *    pending and unobserved counts plus the deterministic/heuristic
 *    confidence split off the attributed pull requests — never a
 *    durability percentage.
 *  - Dedup is downstream. The item id embeds a stable hash of the group
 *    identity (dimension + recorded group name — never the counts or
 *    timestamps), so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; shifted tallies do
 *    not spawn twin items, and a group that recovers simply stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, group names and example PR urls are scrubbed and
 *    flattened to one line, and the brief names the ledgers and report
 *    command with the usual no-change escape when the window no longer
 *    reproduces.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  buildFleetEvalReport,
  type EvalBreakageJoin,
  type EvalGroupRow,
  type EvalObservationRow,
  type EvalPullRequest,
  type EvalRevertJoin,
  type FleetEvalReport,
} from '../fleet/eval-report.js';
import { readPostMergeObservations } from '../fleet/post-merge-observations.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  MERGE_BISECT_TAIL_BYTES,
  redMasterBreakageKeys,
  RED_MASTER_JOURNAL_RELATIVE,
} from './merge-bisect-backlog.js';
import { readRevertOutcomeRecords, type RevertLedgerRead } from './revert-ledger.js';
import { standingRevertedPrKeys } from './reverted.js';

/** Items one call may emit; group cells are bounded upstream but unbounded in practice. */
export const POSTMERGE_MAX_ITEMS = 8;
const POSTMERGE_ITEM_HARD_MAX = 25;
/**
 * Adverse post-merge outcomes inside the window a group needs before it
 * counts as recurring — the fleet's RECURRING_FAILURES convention the
 * sibling feeds apply to their own tallies.
 */
export const POSTMERGE_RECURRING = 3;
/**
 * The report window: the same 30 days the standing merge pass's own
 * evalReport dep folds, generous enough for the observation passes'
 * follow-up and stability windows to have landed.
 */
export const POSTMERGE_WINDOW_DAYS = 30;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: lane and tier evidence is this repo's machinery. */
const FLEET_REPO = 'ashlrai/phantom';
/** Example pull requests quoted per group inside one prompt. */
const MAX_EXAMPLES = 3;
/** Ledger-recorded labels are unbounded text; flatten, scrub and cap before they reach a prompt. */
const MAX_FIELD_CHARS = 96;

export interface PostMergeItemsOptions {
  /** Backlog target in owner/name form; repo items must name the same repository, lane/tier items require the fleet's own. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Injected jobs-ledger content (tests); skips the ledger read when set. A bare string is a complete read, { text, truncated } a bounded tail. */
  jobsText?: string | { text: string; truncated: boolean };
  /**
   * Injected observation evidence (tests); skips the signed-ledger read
   * when set. Same shape buildFleetEvalReport consumes: the read's
   * sourceState plus the rows mapped to { outcome, mergeCommit,
   * confidence }.
   */
  observations?: { sourceState: 'healthy' | 'missing' | 'degraded'; rows: EvalObservationRow[] };
  /**
   * Standing revert join forwarded to the fold (tests); undefined
   * resolves the live union — standingRevertedPrKeys(), the same set
   * `phm fleet outcomes`, `phm fleet eval-report` and `phm select`
   * fold. null reports the channel 'unreported' and joins nothing.
   */
  revertJoin?: EvalRevertJoin | null;
  /**
   * Red-master breakage join forwarded to the fold (tests); undefined
   * reads the bounded tail of <runsDir>/metrics/red-master.jsonl —
   * the same journal `phm fleet eval-report` folds. null reports
   * 'unreported' and joins nothing.
   */
  breakageJoin?: EvalBreakageJoin | null;
  /** Report window in days (default POSTMERGE_WINDOW_DAYS). */
  windowDays?: number;
  /** Most items one call emits (default POSTMERGE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the report window (default: now). */
  now?: Date;
}

/** Ledger-recorded names are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: string, max: number = MAX_FIELD_CHARS): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const isAdverse = (durability: EvalPullRequest['durability']): boolean =>
  durability === 'reverted' || durability === 'regressed' || durability === 'followed-up';

const adverseCount = (group: EvalGroupRow): number => group.reverted + group.regressed + group.followedUp;

interface GroupCandidate {
  dim: 'lane' | 'tier' | 'laneTier' | 'repo' | 'model';
  /** The fold's recorded group name, verbatim. */
  name: string;
  group: EvalGroupRow;
}

/**
 * Whether the pull request's recorded attribution lands in the named
 * group cell. Lane+tier cells are recorded as 'lane:tier' with
 * 'unattributed' filling a missing side — the same join the fold's
 * entry.laneTier applies, reconstructed here from the pull request's
 * own lane/tier fields so the match stays exact.
 */
function prInGroup(pr: EvalPullRequest, dim: GroupCandidate['dim'], name: string): boolean {
  if (dim === 'lane') return pr.lane === name;
  if (dim === 'tier') return pr.tier === name;
  if (dim === 'laneTier') return `${pr.lane ?? 'unattributed'}:${pr.tier ?? 'unattributed'}` === name;
  if (dim === 'model') return pr.model === name;
  return pr.repo === name;
}

/**
 * The pull requests behind one group cell: adverse-durability entries whose
 * recorded attribution matches the group's own dimension value, newest merge
 * first. Attribution fields come from the same fold pass that built the
 * groups, so the match is exact — never a re-derived guess.
 */
function groupExamples(report: FleetEvalReport, dim: GroupCandidate['dim'], name: string): EvalPullRequest[] {
  return report.pullRequests
    .filter((pr) => isAdverse(pr.durability) && prInGroup(pr, dim, name))
    .sort((a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? ''))
    .slice(0, MAX_EXAMPLES);
}

/** Deterministic vs heuristic adverse evidence across the group's example set and the whole cohort. */
function confidenceSplit(report: FleetEvalReport, dim: GroupCandidate['dim'], name: string): { deterministic: number; heuristic: number } {
  const split = { deterministic: 0, heuristic: 0 };
  for (const pr of report.pullRequests) {
    if (!isAdverse(pr.durability) || !prInGroup(pr, dim, name)) continue;
    if (pr.durabilityConfidence === 'deterministic') split.deterministic++;
    else if (pr.durabilityConfidence === 'heuristic') split.heuristic++;
  }
  return split;
}

const NO_CHANGE = 'If the pattern no longer reproduces — the window rolled forward, the offending lane/tier/model/repo changed, or the cause is owner-only (credentials, billing, a protected gate) — report no-change and name the evidence.';

/**
 * How the group's dimension reads inside a sentence. Lane+tier cells are
 * recorded as 'lane:tier'; quoting the halves as "lane 'x' at tier 'y'"
 * reads better than the raw recorded name while the id and hash keep the
 * verbatim join.
 */
function cellPhrase(dim: GroupCandidate['dim'], name: string): string {
  if (dim !== 'laneTier') return `${dim} '${fieldText(name)}'`;
  const sep = name.indexOf(':');
  if (sep === -1) return `lane+tier '${fieldText(name)}'`;
  return `lane '${fieldText(name.slice(0, sep))}' at tier '${fieldText(name.slice(sep + 1))}'`;
}

function postMergePrompt(candidate: GroupCandidate, report: FleetEvalReport): string {
  const { dim, name, group } = candidate;
  const label = fieldText(name);
  const cell = cellPhrase(dim, name);
  const examples = groupExamples(report, dim, name);
  const split = confidenceSplit(report, dim, name);
  const merged = group.merged;
  const tally = `${merged} merged PR(s) attributed to ${cell} inside the ${report.window.days}-day window: ` +
    `${group.reverted} reverted, ${group.regressed} regressed, ${group.followedUp} followed-up ` +
    `(${group.pending} still pending, ${group.unobserved} unobserved).`;
  const confidence = split.deterministic + split.heuristic > 0
    ? ` Adverse confidence: ${split.deterministic} deterministic, ${split.heuristic} heuristic.`
    : '';
  const exampleLine = examples.length > 0
    ? ` Example pull requests: ${examples.map((pr) => `${fieldText(pr.url, 160)} (${pr.durability})`).join(', ')}.`
    : '';
  const lead = [
    dim === 'repo'
      ? `Phantom's signed post-merge observation ledger recorded recurring adverse outcomes on merges into '${label}' — work that later reverted, regressed or needed follow-up fixes — the self-improvement work this backlog exists for.`
      : `Phantom's signed post-merge observation ledger recorded recurring adverse outcomes on merges produced through ${cell} — work that later reverted, regressed or needed follow-up fixes — the self-improvement work this backlog exists for.`,
    '',
    tally + confidence + exampleLine,
    '',
  ];
  const evidence = 'The evidence is $ASHLR_HOME/fleet/post-merge-observations.jsonl (signed, observation-only) joined to metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), plus the standing revert union (the improve outcome ledger, cloud tasks, the revert-outcomes scan journal, post-merge observations and the authority index — improve/reverted.ts) and the metrics/red-master.jsonl culprit keys every sibling outcome consumer folds; `phm fleet eval-report --json` folds the same inputs into per-lane, per-tier, per-lane+tier, per-repo and per-model durability tallies.';
  const body: Record<GroupCandidate['dim'], string> = {
    lane: [
      evidence,
      '',
      `A lane whose merges keep coming back adverse is producing work that does not hold: find whether the lane's prompt template, model assignment, scope rules or verification bar in this repository's fleet machinery (src/core/fleet/, queue specs, lane launch paths) lets through the failure mode the observations recorded — a revert means the change was wrong, a regression means it broke what was green, a follow-up means it shipped incomplete. Fix the cause in this repository. ${NO_CHANGE}`,
    ].join('\n'),
    tier: [
      evidence,
      '',
      `A tier whose merges keep coming back adverse is a job class whose briefs outrun its verification: find whether the tier's scope budget, required checks or job-brief template in this repository's fleet machinery and queue conventions let the recorded failure mode through — work too large for its checks, or checks too weak for its scope. Fix the cause in this repository. ${NO_CHANGE}`,
    ].join('\n'),
    laneTier: [
      evidence,
      '',
      `A lane+tier cell (the recorded '${label}') whose merges keep coming back adverse is a dispatch pairing that does not hold: this lane's executor at this tier's scope and checks ships work that reverts, regresses or needs follow-up. Find whether the fleet machinery's tier scope budgets, required checks or job-brief templates (src/core/fleet/, queue specs, lane launch paths) assume verification this lane at this tier does not run, or whether the lane's prompt template at this tier lets the recorded failure mode through. Fix the cause in this repository. ${NO_CHANGE}`,
    ].join('\n'),
    model: [
      evidence,
      '',
      `A model whose merges keep coming back adverse produces diffs that do not hold under this fleet's verification: find whether the router keeps assigning this model work its checks cannot catch — the model bindings and outcome posteriors in this repository's routing machinery (src/core/routing/, src/core/router/, lane catalogs) — or whether this model needs a stronger required-check profile for the work classes it is losing on. Fix the cause in this repository. ${NO_CHANGE}`,
    ].join('\n'),
    repo: [
      evidence,
      '',
      `A repository whose merges keep coming back adverse either has gates that let the failure mode through or attracts job briefs that miss it: find whether this repository's own verification (its test suites, gates, review conventions) should have caught the recorded reverts/regressions/follow-ups, or whether the fleet's job briefs for it under-scope the risk. Fix the cause in this repository. ${NO_CHANGE}`,
    ].join('\n'),
  };
  return [...lead, body[dim]].join('\n');
}

function postMergeItem(candidate: GroupCandidate, report: FleetEvalReport, repo: string): CloudBacklogItem {
  const { dim, name } = candidate;
  const label = fieldText(name);
  const titles: Record<GroupCandidate['dim'], string> = {
    lane: `Fleet lane '${label}' merges keep coming back adverse`,
    tier: `Fleet tier '${label}' merges keep coming back adverse`,
    laneTier: `Fleet lane+tier '${label}' merges keep coming back adverse`,
    model: `Fleet model '${label}' merges keep coming back adverse`,
    repo: `Merges into '${label}' keep coming back adverse`,
  };
  const id = `postmerge-${dim}-${createHash('sha256').update(`${dim}:${name}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: titles[dim].slice(0, MAX_TITLE_CHARS),
    prompt: postMergePrompt(candidate, report),
    area: 'post-merge-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * The standing revert join's live read — the same resolved set
 * `phm fleet outcomes`, `phm fleet eval-report` and `phm select` fold
 * (standingRevertedPrKeys: the improve outcome ledger, cloud tasks, the
 * revert-outcomes scan journal, post-merge observations and the
 * authority index). The scan journal is read once and shared so
 * ledgerState reports exactly the read the fold consumed; a failed
 * read is 'unreadable' and contributes no scan keys while the sibling
 * sources still fold — the same wiring src/cli/fleet-eval-report.ts
 * applies.
 */
function liveRevertJoin(): EvalRevertJoin {
  let scan: RevertLedgerRead;
  try {
    scan = readRevertOutcomeRecords();
  } catch {
    scan = { records: [], intact: false, reasons: ['read-failed'], state: 'unreadable' };
  }
  const ledgerState = scan.state === 'missing' ? 'missing'
    : scan.state === 'read' ? 'read'
    : scan.reasons.includes('ledger-too-large') ? 'too-large' : 'unreadable';
  return { keys: standingRevertedPrKeys(undefined, undefined, scan), ledgerState };
}

/**
 * The red-master breakage join's live read: the bounded no-follow tail of
 * <runsDir>/metrics/red-master.jsonl folded to standing `owner/repo#n`
 * culprit keys — the same journal and bound `phm fleet eval-report`
 * applies. A missing or unreadable journal contributes no keys and
 * reports its own state; it never withholds the observation-ledger
 * evidence beside it.
 */
async function liveBreakageJoin(journalPath: string): Promise<EvalBreakageJoin> {
  const tail = await readLedgerTail(journalPath, MERGE_BISECT_TAIL_BYTES);
  if (tail.state !== 'read') {
    return { keys: new Set<string>(), state: tail.state, truncated: false };
  }
  return { keys: redMasterBreakageKeys(tail.text), state: 'read', truncated: tail.truncated };
}

/**
 * Backlog items for recurring adverse post-merge outcomes, strongest
 * evidence first. Total: any read, degraded source or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function postMergeBacklogItems(opts: PostMergeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    const targetRepo = repo.toLowerCase() === 'phantom' ? FLEET_REPO : repo.toLowerCase();
    const targetIsFleet = targetRepo === FLEET_REPO;
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');

    const jobs = opts.jobsText !== undefined
      ? { state: 'read' as const, text: typeof opts.jobsText === 'string' ? opts.jobsText : opts.jobsText.text, truncated: typeof opts.jobsText === 'string' ? false : opts.jobsText.truncated }
      : await readLedgerTail(join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE));
    if (jobs.state !== 'read') return [];

    const observations = opts.observations ?? (() => {
      const read = readPostMergeObservations();
      return {
        sourceState: read.sourceState,
        rows: read.observations.map((o): EvalObservationRow => ({
          outcome: o.outcome,
          mergeCommit: o.mergeCommit,
          confidence: o.confidence,
        })),
      };
    })();
    // Healthy-only evidence bar: 'missing' is a clean empty ledger (no
    // adverse rows can exist), 'degraded' means the signed read could not
    // be trusted — conflicts, invalid rows or limits — so the source
    // stays quiet rather than guessing which merges came back adverse.
    if (observations.sourceState === 'degraded') return [];

    const report = buildFleetEvalReport({
      jobsText: { text: jobs.text, truncated: jobs.truncated },
      observations,
      nowMs: (opts.now ?? new Date()).getTime(),
      windowDays: opts.windowDays ?? POSTMERGE_WINDOW_DAYS,
      // The same standing post-merge evidence joins every sibling outcome
      // consumer folds: the resolved standing revert union and the
      // red-master journal's recorded culprit PRs. Each resolves
      // independently and fails closed — an unreadable journal
      // contributes no keys, never a fabricated verdict, and never
      // withholds the observation-ledger evidence beside it.
      revertJoin: opts.revertJoin !== undefined ? opts.revertJoin : liveRevertJoin(),
      breakageJoin: opts.breakageJoin !== undefined
        ? opts.breakageJoin
        : await liveBreakageJoin(join(runsDir, RED_MASTER_JOURNAL_RELATIVE)),
    });

    const candidates: GroupCandidate[] = [];
    if (targetIsFleet) {
      for (const group of report.byLane) {
        if (group.name === 'unattributed') continue;
        if (adverseCount(group) >= POSTMERGE_RECURRING) candidates.push({ dim: 'lane', name: group.name, group });
      }
      for (const group of report.byTier) {
        if (group.name === 'unattributed') continue;
        if (adverseCount(group) >= POSTMERGE_RECURRING) candidates.push({ dim: 'tier', name: group.name, group });
      }
      for (const group of report.byLaneTier) {
        // A cell recorded 'unattributed:<tier>' or '<lane>:unattributed'
        // (or both) carries only the attributed side's evidence — the
        // lane and tier items already speak for it.
        if (group.name.startsWith('unattributed:') || group.name.endsWith(':unattributed')) continue;
        if (adverseCount(group) >= POSTMERGE_RECURRING) candidates.push({ dim: 'laneTier', name: group.name, group });
      }
      for (const group of report.byModel) {
        if (group.name === 'unattributed') continue;
        if (adverseCount(group) >= POSTMERGE_RECURRING) candidates.push({ dim: 'model', name: group.name, group });
      }
    }
    for (const group of report.byRepo) {
      if (group.name.trim().toLowerCase() !== targetRepo) continue;
      if (adverseCount(group) >= POSTMERGE_RECURRING) candidates.push({ dim: 'repo', name: group.name, group });
    }
    // Strongest recorded evidence first; identity fields last so the order is total.
    candidates.sort((a, b) =>
      adverseCount(b.group) - adverseCount(a.group)
      || b.group.merged - a.group.merged
      || a.dim.localeCompare(b.dim)
      || a.name.localeCompare(b.name));
    const limit = Math.max(1, Math.min(opts.limit ?? POSTMERGE_MAX_ITEMS, POSTMERGE_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((candidate) => postMergeItem(candidate, report, repo));
  } catch {
    return [];
  }
}
