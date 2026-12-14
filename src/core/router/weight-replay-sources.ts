/**
 * weight-replay-sources.ts — the evidence-source contract the
 * weight-replay sync reports and the pass journal/backlog classify,
 * in a leaf module with no runtime imports.
 *
 * The fifteen names are the replay row's whole side-source
 * vocabulary: buildWeightReplayRow (src/core/router/weight-replay-sync.ts)
 * records one state per source the readRouterOutcomes fold joined —
 * the outcome fold's fourteen side ledgers — plus the recorded
 * router.weights.v1 tune-weights journal readTuneWeightTable folds
 * for the tune_weights policy slice. The names are the row's own
 * `sources` keys verbatim (snake_case, the wire spelling), so a
 * 'src-<name>-<state>' pass-journal signal names exactly the cell the
 * router.weight-replay.v1 row reported. The pass journal
 * (improve/weight-replay-pass-journal.ts) classifies those signals in
 * this order and the backlog fold (improve/weight-replay-pass-backlog.ts)
 * parses them back. Keeping the contract here — type-only imports
 * only, so this module adds no runtime edge — lets those discovery
 * feeds name the sources without pulling weight-replay-sync.ts's
 * module graph (and its eval-harness surface) into the
 * improve-discovery import closure.
 */
import type { AuthorityJoinState, LedgerReadState } from './outcomes.js';
import type { LaneScoresRead } from '../eval/passk.js';

/**
 * The side sources the replay row reports, in row order: the outcome
 * fold's own evidence block first (eval through job_cost, the same
 * order the row's `sources` map declares), then the tune-weights
 * journal read. The jobs ledger and the replay journal keep their own
 * src-ledger-<state> / src-journal-<state> signals and are
 * deliberately not members.
 */
export const WEIGHT_REPLAY_SOURCE_NAMES = [
  'eval',
  'spend',
  'market',
  'empty_tags',
  'dupcheck',
  'merge_events',
  'red_master',
  'revert_ledger',
  'authority',
  'reward',
  'launch_cost',
  'cross_review',
  'review_signal',
  'job_cost',
  'router_weights',
] as const;
export type WeightReplaySourceName = (typeof WEIGHT_REPLAY_SOURCE_NAMES)[number];

/**
 * One side source's read state for the replay — the union of the
 * vocabularies the joined reads actually report: the tail reads'
 * LedgerReadState (including 'too-large' on revert_ledger's
 * whole-file read), the authority join's AuthorityJoinState, the
 * lane-scores projection's LaneScoresRead state and the tune-weights
 * journal's LedgerTailState (a subset of LedgerReadState). `truncated`
 * marks a bounded-tail read that clipped older bytes outside the
 * returned window; the whole-file reads (eval, revert_ledger,
 * authority) always report false.
 */
export type WeightReplaySourceState =
  | LedgerReadState
  | AuthorityJoinState
  | LaneScoresRead['state'];

export interface WeightReplaySourceRead {
  state: WeightReplaySourceState;
  truncated: boolean;
}

/**
 * The side-source states that signal: a present-but-broken file is
 * never a designed absence, while 'missing' may simply mean the
 * channel has no evidence yet — the learn-propose convention the
 * sibling tune-weights journal applies. The set is the flat union of
 * every joined read's vocabulary ('unreadable'/'not-file'/'too-large'
 * on the tail and whole-file reads, 'broken' on the authority chain,
 * 'degraded' on the lane-scores projection); a state a source cannot
 * report simply never occurs, so no per-source vocabulary table is
 * needed. The pass journal classifies 'src-<name>-<state>' signals
 * against it and the pass backlog parses them back — one constant,
 * both sides.
 */
export const WEIGHT_REPLAY_ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set([
  'unreadable',
  'not-file',
  'too-large',
  'broken',
  'degraded',
]);

/**
 * Project a built row's `sources`/`truncated_sources` evidence into
 * the typed per-source read map the sync result carries. Only the
 * contract names are kept — 'jobs' stays the primary ledger cell's
 * business — and a source the row never reported stays absent:
 * unknown is never a guessed 'read'. The row's state strings are the
 * fold's own typed values; a foreign spelling simply never matches
 * the adverse set and prints verbatim in detail.
 */
export function weightReplaySourceReads(
  sources: Readonly<Record<string, string>>,
  truncatedSources: readonly string[],
): Partial<Record<WeightReplaySourceName, WeightReplaySourceRead>> {
  const truncated = new Set(truncatedSources);
  const reads: Partial<Record<WeightReplaySourceName, WeightReplaySourceRead>> = {};
  for (const name of WEIGHT_REPLAY_SOURCE_NAMES) {
    const state = sources[name];
    if (typeof state !== 'string' || state === '') continue;
    reads[name] = { state: state as WeightReplaySourceState, truncated: truncated.has(name) };
  }
  return reads;
}
