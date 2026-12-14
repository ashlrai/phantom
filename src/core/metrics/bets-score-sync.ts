/**
 * Scheduled bet scoring — the missing automated leg of the bets lane
 * (RQ-BETS-LANE-1). `phm bets score` stayed a manual verb: launched bets
 * accumulated lane-hours and cycles the ledger could never judge, so the
 * kill-fast cycle the lane exists for never fired and the bet-outcome,
 * bandit-outcome and bet-audit backlog feeds starved for kept/killed
 * evidence — the same stall measure-sync.ts documents for `phm improve
 * measure`.
 *
 * This pass gates on the cheap read first: one bounded tail of
 * metrics/bets.jsonl through readBets. With no launched bet it returns
 * without touching collectLoop — no gh calls, no Info.plist, no node or
 * teammate reads — so the hourly tick costs a single small file read in
 * the common case. Only while a bet is actually launched does it run one
 * scoreCycle, the same pass `phm bets score` drives: collect the loop
 * once, score every launched bet, append each decision (hold included —
 * the cycle count IS the score-event count, so holds must land for
 * maxCycles to mean anything) and refresh bets-share.json, the file
 * dispatchd will read once its pinned promotion lands.
 *
 * Honesty rules, same as the sibling syncs:
 *  - Total. An unreadable ledger yields no writes; a failed score cycle
 *    returns reason 'score-failed' and never throws into the scheduler.
 *    scoreCycle itself can decline the cycle — 'jobs-ledger-unreadable'
 *    when metrics/jobs.jsonl cannot be read and every bet observation
 *    would fold fabricated zeros — and the reason passes through
 *    verbatim. scoreCycle appends every decision in one write before the share
 *    file, so a mid-cycle failure can leave score events landed with the
 *    share stale — the next pass re-reads the ledger and continues, and
 *    appended stays 0 because this pass confirmed no complete write.
 *  - The gate is an optimization, not a correctness boundary: a bet
 *    launched between the gate read and the cycle is scored by the
 *    cycle's own fresh readBets, and one launched just after a skipped
 *    gate waits for the next tick — hourly cadence, never lost.
 *  - Scoring is evidence, not dispatch. This pass never touches the
 *    queue, ready.tsv or dispatchd; bets-share.json stays advisory until
 *    the pinned dispatcher change ships through Security review.
 */
import { readBets, scoreCycle, type ScoreCycle } from './bets-store.js';
import type { BetsFold } from './bets.js';
import {
  defaultLoopReaders,
  runsRoot,
  type LoopReaders,
} from './loop-collect.js';

export interface SyncBetScoringDeps {
  /** Fleet runs dir; defaults to runsRoot(env) — ASHLR_RUNS_DIR, then ~/.ashlr-runs. */
  runsDir?: string;
  /** Environment for runsRoot/defaultLoopReaders; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Injected LoopReaders for the scoring cycle; defaults to defaultLoopReaders(env) with runsDir applied. */
  readers?: LoopReaders;
  /** Ledger fold; defaults to readBets. */
  readBets?: (runsDir: string) => Promise<BetsFold>;
  /** One scoring cycle; defaults to scoreCycle. */
  scoreCycle?: (readers: LoopReaders) => Promise<ScoreCycle>;
}

export interface SyncBetScoring {
  /** The gate fold completed; false only when the ledger read itself failed. */
  intact: boolean;
  /** Bets the fold saw, and how many still await a decision. */
  bets: number;
  launched: number;
  /** Ledger lines the fold ignored (malformed or off-contract). */
  ignored: number;
  /** Score decisions the cycle computed; 0 when no cycle ran. */
  decisions: number;
  /** 'score' ledger events appended by a completed cycle this pass. */
  appended: number;
  kept: number;
  killed: number;
  hold: number;
  /** Why no cycle ran, or that it failed; absent after a completed cycle. */
  reason?: 'ledger-unavailable' | 'no-launched-bets' | 'score-failed' | NonNullable<ScoreCycle['reason']>;
}

/**
 * Score every launched bet once when the ledger shows one waiting, else
 * cost one bounded file read. Safe to run on a timer: never throws, and a
 * second pass over unchanged evidence appends another honest cycle —
 * that is the designed cadence, since each score event is one cycle of
 * the bet's maxCycles budget.
 */
export async function syncBetScoring(deps: SyncBetScoringDeps = {}): Promise<SyncBetScoring> {
  const out: SyncBetScoring = {
    intact: true, bets: 0, launched: 0, ignored: 0,
    decisions: 0, appended: 0, kept: 0, killed: 0, hold: 0,
  };
  const env = deps.env ?? process.env;
  const runsDir = deps.runsDir ?? runsRoot(env);
  const foldBets = deps.readBets ?? readBets;
  let fold: BetsFold;
  try {
    fold = await foldBets(runsDir);
  } catch {
    return { ...out, intact: false, reason: 'ledger-unavailable' };
  }
  out.bets = fold.bets.length;
  out.ignored = fold.ignored;
  out.launched = fold.bets.filter((b) => b.status === 'launched').length;
  if (out.launched === 0) return { ...out, reason: 'no-launched-bets' };

  const readers = deps.readers ?? { ...defaultLoopReaders(env), runsDir };
  const cycle = deps.scoreCycle ?? ((r: LoopReaders) => scoreCycle(r));
  let result: ScoreCycle;
  try {
    result = await cycle(readers);
  } catch {
    return { ...out, reason: 'score-failed' };
  }
  // The cycle itself declined to score — its observation ledger could not
  // be read honestly. The reason rides the pass result so the scheduled-sync
  // journal records it as an adverse signal instead of a silent zero-decision pass.
  if (result.reason !== undefined) return { ...out, reason: result.reason };
  out.decisions = result.decisions.length;
  // scoreCycle appends every decision in one write before the share file;
  // written=false only under dryRun, which this pass never requests.
  out.appended = result.written ? result.decisions.length : 0;
  for (const d of result.decisions) {
    if (d.decision === 'kept') out.kept += 1;
    else if (d.decision === 'killed') out.killed += 1;
    else out.hold += 1;
  }
  return out;
}
