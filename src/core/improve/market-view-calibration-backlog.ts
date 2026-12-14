/**
 * Work-market per-lane view calibration → self-improvement backlog
 * items.
 *
 * Every route_decision row dispatchd's claim loop writes to
 * metrics/work-market.jsonl carries `ranking_inputs` — the
 * lane_view() snapshot choose() sorted the eligible lanes on at that
 * instant (contrib/mac/work_market.py): each lane's recorded
 * `empty_rate`/`yield_rate`, [0, 1] fractions the market's eligible-
 * lane sort reads as quality signals. The outcome fold joins each
 * job's newest decision row and attaches the entry for the lane that
 * actually ran the job as `o.market_view`
 * (src/core/router/outcomes.ts) — the market's decision-time
 * estimate for the executor that produced the outcome, carried on
 * every RouterOutcome the retained jobs-ledger window yields.
 *
 * foldMarketViewOutcomes (src/core/router/market-view-outcomes.ts)
 * answers the pooled dose-response question — band every recorded
 * figure and tally realized outcomes per band — but pooled bands
 * cannot see per-lane bias: lane A reading yield 0.9 while realizing
 * 0.5 and lane B reading 0.4 while realizing 0.6 land in different
 * bands yet cancel in the pooled read, and a lane whose estimate is
 * systematically wrong keeps ranking on it every tick. Until now
 * nothing scored the estimates per lane: foldMarketViewCalibration
 * (src/core/router/market-view-calibration.ts) pairs every recorded
 * yield_rate/empty_rate with the realized held-merge/empty verdict
 * of the jobs that lane ran and reports the Brier score and signed
 * mean gap per lane — and marketViewCalibrationBacklogItems carries
 * each materially miscalibrated lane into discoverBacklog, so `phm
 * improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources beside it.
 *
 * A lane emits when a signal's scored pairs reach
 * MARKET_VIEW_CAL_MIN_SCORED inside the retained outcome window AND
 * the absolute mean gap reaches MARKET_VIEW_CAL_GAP_BAR — the
 * estimate's systematic bias is large enough to reorder the
 * market's eligible-lane sort against its neighbors, not sampling
 * noise. Both signals are checked independently and either breach
 * emits the lane once, with both tallies quoted.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readRouterOutcomes applies its own bounded no-follow
 *    tails to jobs.jsonl and every joined ledger; nothing is written
 *    and no network is touched. A missing, unreadable or oversized
 *    jobs ledger — or any state but 'read' — yields no items;
 *    truncated tails are stated as lower bounds in the prompt.
 *  - Only recorded pairs score. The fold counts a (estimate,
 *    outcome) pair only when the market_view carried the signal AND
 *    the realized verdict is non-null; merged:null outcomes are
 *    unknown evidence, never failures, and outcomes with no joined
 *    market_view join no lane at all.
 *  - Fleet machinery only: market_view describes this install's
 *    lanes, so items emit only when the backlog target's repository
 *    name is 'phantom', the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the lane identity —
 *    never the counts or gaps — so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new; a lane whose
 *    estimates recalibrate simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  foldMarketViewCalibration,
  type MarketViewLaneCalibration,
} from '../router/market-view-calibration.js';
import {
  readRouterOutcomes,
  type RouterOutcomeEvidenceRow,
  type RouterOutcomeRead,
} from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; per-lane cells stay well under this on a real fleet. */
export const MARKET_VIEW_CAL_MAX_ITEMS = 8;
const MARKET_VIEW_CAL_ITEM_HARD_MAX = 16;
/**
 * Scored (estimate, outcome) pairs a signal needs before its gap
 * verdict means anything — the same order as the weight fold's
 * 20-known-outcome floor, lowered because market_view joins only the
 * subset of outcomes whose newest decision carried ranking_inputs.
 * Below it a lane's gap is sampling noise, never an item.
 */
export const MARKET_VIEW_CAL_MIN_SCORED = 12;
/**
 * Absolute mean gap at which the market's ranking input is
 * materially biased: the estimate's systematic error reaches a
 * quarter of the [0, 1] probability scale — wide enough to reorder
 * the eligible-lane sort against neighboring lanes, narrow enough
 * that a merely-noisy trailing estimate stays quiet.
 */
export const MARKET_VIEW_CAL_GAP_BAR = 0.25;
/** The fleet's own repository label: market evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded lane names are already shape-bounded; scrub and cap defensively before display. */
const MAX_LANE_CHARS = 64;

/** Options for marketViewCalibrationBacklogItems — every field optional except repo; tests inject dirs and the authority join. */
export interface MarketViewCalibrationItemsOptions {
  /** Repository the discovered work targets; items emit only for the fleet's own repository. */
  repo: string;
  /** Ashlr state home override (tests); defaults to os.homedir(). */
  homeDir?: string;
  /** Runs directory override (tests); defaults to $ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Ashlar dir override forwarded to readRouterOutcomes (tests). */
  ashlarDir?: string;
  /** Authority-ledger evidence override forwarded to readRouterOutcomes (tests). */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
  /** Minimum scored pairs per signal before its gap can emit (default MARKET_VIEW_CAL_MIN_SCORED). */
  minScored?: number;
  /** Absolute gap bar per signal (default MARKET_VIEW_CAL_GAP_BAR). */
  gapBar?: number;
  /** Most items one call emits (default MARKET_VIEW_CAL_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const rate = (v: number | null): string => (v === null ? 'unknown' : v.toFixed(3));
const signed = (v: number): string => `${v > 0 ? '+' : ''}${v.toFixed(3)}`;

/** Which of the lane's signals breached the bars, with the worst breach first for the sort key. */
interface Breach {
  signal: 'yield' | 'empty';
  gap: number;
}

function breaches(cal: MarketViewLaneCalibration, minScored: number, gapBar: number): Breach[] {
  const out: Breach[] = [];
  if (cal.yield_scored >= minScored && cal.yield_gap !== null && Math.abs(cal.yield_gap) >= gapBar) {
    out.push({ signal: 'yield', gap: cal.yield_gap });
  }
  if (cal.empty_scored >= minScored && cal.empty_gap !== null && Math.abs(cal.empty_gap) >= gapBar) {
    out.push({ signal: 'empty', gap: cal.empty_gap });
  }
  return out.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
}

const SIGNAL_WORD: Record<Breach['signal'], string> = {
  yield: 'yield_rate',
  empty: 'empty_rate',
};

const SIGNAL_MEANING: Record<Breach['signal'], string> = {
  yield:
    `yield_rate is the market's recorded per-lane merge-yield estimate — the host adaptive controller's lanes.*.yield_rate signal when fresh (queue/adaptive.json, honored only within the writer's 300 s bound), else the lane's own recent finish-derived yield — one of choose()'s eligible-lane sort keys ranked as -(yield_rate or 0.5). Scored here against each job's held-merge verdict (merged with no recorded revert; a reverted merge scores 0, an unresolved merged:null job scores nothing).`,
  empty:
    `empty_rate is the market's recorded per-lane empty-finish fraction — the host adaptive signal when fresh, otherwise the mean of the lane's last 20 finish rows in metrics/jobs.jsonl — a choose() sort key ahead of yield_rate. Scored here against each job's recorded empty-diff verdict (empty non-null on a finish row).`,
};

const EVIDENCE =
  'The evidence is the retained metrics/jobs.jsonl outcome window joined to metrics/work-market.jsonl route_decision ranking_inputs under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): each outcome carries market_view — the newest decision row\'s ranking_inputs entry for the lane that ran the job — and this feed\'s fold (src/core/router/market-view-calibration.ts) scores every recorded yield_rate/empty_rate against the realized held-merge/empty verdict of the jobs that lane ran. `phm router outcomes --json` prints the same market_view fields per job; `phm fleet router-weights --json` folds the same outcome window into per-(work_class, lane) held-merge proposals; the pooled dose-response read is foldMarketViewOutcomes (src/core/router/market-view-outcomes.ts) behind `phm router outcomes`\'s market-view cells.';

const PINNED_NOTE =
  ' contrib/mac/work_market.py, contrib/mac/dispatchd.py and the host adaptive controller (queue/adaptive.json) are pinned or host-side machinery: a fix there needs Security review and re-pin or owner ops — prefer evidence-backed changes in this repository\'s src/ where the cause lives, and document host-side findings for the owner rather than working around them.';

const NO_CHANGE =
  'If the window has rolled forward, the gap traces to a regime change the trailing estimate has since caught up with (a lane\'s work_class mix shifting, a model or executor swap, a quota window that reset), the scored pairs are too few to mean anything at this checkout\'s retention, or this checkout is not the fleet repository the journals describe — report no-change and name the evidence.';

function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.truncated) parts.push('the jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older outcomes may exist beyond the retained window');
  // market_view is the whole evidence basis: a degraded work-market
  // join means fewer outcomes carry a view at all — name it first.
  if (read.market_state !== 'read') {
    parts.push(`the work-market ledger is ${read.market_state}, so market_view joins are missing — scored pairs cover only outcomes whose newest decision row still parsed`);
  } else if (read.market_truncated) {
    parts.push('the work-market read is a bounded newest-bytes tail, so market_view joins cover only the newest decisions — older outcomes read as having no recorded view');
  }
  // The held-merge verdict the yield signal scores against depends on
  // revert coverage: a degraded revert join lets reverted merges read
  // as held, biasing the realized side of every yield pair.
  if (read.revert_ledger_state !== 'read') {
    parts.push(`the revert-outcomes ledger is ${read.revert_ledger_state}, so scan-detected reverts are unjoined — a reverted merge can read as held`);
  }
  if (read.authority_state === 'broken') {
    parts.push('the authority ledger chain is broken, so revert joins cover only the verified prefix — post-break reverts stay invisible');
  } else if (read.authority_state !== 'read') {
    parts.push(`the authority ledger is ${read.authority_state}, so authority-recorded reverts are unjoined`);
  }
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}

function calibrationPrompt(cal: MarketViewLaneCalibration, read: RouterOutcomeRead, minScored: number, gapBar: number): string {
  const lane = fieldText(cal.lane, MAX_LANE_CHARS);
  const hit = breaches(cal, minScored, gapBar);
  const lines: string[] = [];
  for (const b of hit) {
    if (b.signal === 'yield') {
      lines.push(
        `yield_rate: the market's recorded yield estimate for lane '${lane}' averages ${rate(cal.yield_mean)} over ${cal.yield_known} view-carrying outcomes, but over the ${cal.yield_scored} scored pairs (recorded estimate and resolved merge verdict) it realized a ${rate(cal.yield_scored === 0 ? null : cal.yield_held / cal.yield_scored)} held-merge rate — a signed gap of ${signed(b.gap)} (Brier ${rate(cal.yield_brier)}).`,
      );
    } else {
      lines.push(
        `empty_rate: the market's recorded empty-finish estimate for lane '${lane}' averages ${rate(cal.empty_mean)} over ${cal.empty_known} view-carrying outcomes, but over the ${cal.empty_scored} scored pairs (recorded estimate and recorded empty verdict) it realized a ${rate(cal.empty_scored === 0 ? null : cal.empty_realized / cal.empty_scored)} empty rate — a signed gap of ${signed(b.gap)} (Brier ${rate(cal.empty_brier)}).`,
      );
    }
  }
  const context = `${cal.jobs} outcome(s) carried a market_view for this lane inside the retained window; ${cal.resolved} resolved a merge verdict (${cal.held} held, ${cal.reverted} reverted${cal.merge_rate === null ? '' : `, merge_rate ${cal.merge_rate}`}).`;
  return [
    `Phantom's work market keeps scoring lane '${lane}' on ${hit.map((b) => `'${SIGNAL_WORD[b.signal]}'`).join(' and ')} estimates that miss what the lane's jobs actually realized — the self-improvement work this backlog exists for.`,
    '',
    ...lines,
    '',
    context,
    '',
    `Bars: a signal emits at ${minScored}+ scored pairs and |mean gap| >= ${gapBar} — estimate bias wide enough to reorder choose()'s eligible-lane sort, not sampling noise. ${SIGNAL_MEANING[hit[0]!.signal]} ${hit.length > 1 ? ` ${SIGNAL_MEANING[hit[1]!.signal]}` : ''}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the bias before changing anything: reconcile the lane's own outcome evidence over the same window — its held-merge and empty tallies per work_class ('phm fleet router-weights --json', the lane-yield and empty-family folds in src/core/fleet/, 'phm router outcomes --json' market_view fields). A lane whose mix shifted to harder or emptier work realizes less while its trailing estimate still reflects the old mix — that is a lagging-signal regime change, not a bug; a lane whose outcomes are healthy while the estimate stays biased is a miscalibrated signal, and since the estimate's writer is host-side (queue/adaptive.json through contrib/mac) that finding is documented for the owner rather than patched here. If the estimate is sound and the lane genuinely underperforms, the work is upstream: what producers keep feeding it and how the market's sort should weigh a lane the outcome evidence contradicts. ${PINNED_NOTE} ${NO_CHANGE}`,
    '',
    coverageText(read),
  ].join('\n');
}

function calibrationItem(cal: MarketViewLaneCalibration, read: RouterOutcomeRead, repo: string, minScored: number, gapBar: number): CloudBacklogItem {
  const lane = fieldText(cal.lane, MAX_LANE_CHARS);
  const hit = breaches(cal, minScored, gapBar);
  const worst = hit[0]!;
  const direction = worst.gap > 0 ? 'overestimates' : 'underestimates';
  const id = `market-view-calibration-${createHash('sha256').update(`market-view-calibration:${cal.lane}`).digest('hex').slice(0, 16)}`;
  const title = `Work market ${direction} lane ${lane} on ${hit.map((b) => `'${SIGNAL_WORD[b.signal]}'`).join('/')} over ${worst.signal === 'yield' ? cal.yield_scored : cal.empty_scored} scored outcomes`
    .slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: calibrationPrompt(cal, read, minScored, gapBar),
    area: 'market-view-calibration',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for lanes whose recorded market-view yield/empty
 * estimates are materially miscalibrated against realized outcomes.
 * Total: a missing or degraded jobs ledger, another repository or
 * any read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function marketViewCalibrationBacklogItems(opts: MarketViewCalibrationItemsOptions): Promise<CloudBacklogItem[]> {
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
    // an unknown outcome set, and unknown never becomes a verdict.
    if (read.state !== 'read') return [];
    const minScored = opts.minScored ?? MARKET_VIEW_CAL_MIN_SCORED;
    const gapBar = opts.gapBar ?? MARKET_VIEW_CAL_GAP_BAR;
    const cals = foldMarketViewCalibration(read.outcomes)
      .map((cal) => ({ cal, hit: breaches(cal, minScored, gapBar) }))
      .filter((entry) => entry.hit.length > 0)
      // Worst absolute breach first, then lane — deterministic.
      .sort((a, b) => Math.abs(b.hit[0]!.gap) - Math.abs(a.hit[0]!.gap) || a.cal.lane.localeCompare(b.cal.lane));
    const limit = Math.max(1, Math.min(opts.limit ?? MARKET_VIEW_CAL_MAX_ITEMS, MARKET_VIEW_CAL_ITEM_HARD_MAX));
    return cals.slice(0, limit).map(({ cal }) => calibrationItem(cal, read, repo, minScored, gapBar));
  } catch {
    return [];
  }
}
