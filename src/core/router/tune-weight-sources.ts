/**
 * tune-weight-sources.ts — the evidence-source contract the
 * tune-weights sync reports and the pass journal/backlog classify,
 * in a leaf module with no runtime imports.
 *
 * The sixteen names are the fold's whole side-source vocabulary:
 * tuneRouterWeights (src/core/router/tune.ts) joins the
 * router.outcome.v1 fold's fourteen side ledgers plus its own two
 * bounded-tail reads (the work-market route_decision fallback and the
 * route.shadow.jsonl advisory evaluations) behind every cohort tally
 * and weight. The pass journal (improve/tune-weights-pass-journal.ts)
 * classifies 'src-<name>-<state>' signals in this order and the
 * backlog fold (improve/tune-weights-pass-backlog.ts) parses them
 * back. Keeping the contract here — type-only imports only, so this
 * module adds no runtime edge — lets those discovery feeds name the
 * sources without pulling tune.ts's module graph (and its authority
 * surface) into the improve-discovery import closure.
 * tune-weights-sync.ts re-exports nothing; consumers import the same
 * bindings from here.
 */
import type { AuthorityJoinState, LedgerReadState } from './outcomes.js';
import type { LaneScoresRead } from '../eval/passk.js';

/**
 * The side sources the fold joins, in report order: the outcome
 * fold's own evidence block first (eval through jobCost, the same
 * order inputs.evidence declares), then tune's two own reads. The
 * jobs ledger and the weights journal keep their own
 * src-ledger-<state> / src-journal-<state> signals and are
 * deliberately not members.
 */
export const TUNE_WEIGHTS_SOURCE_NAMES = [
  'eval',
  'spend',
  'market',
  'emptyTags',
  'dupcheck',
  'mergeEvents',
  'redMaster',
  'revertLedger',
  'authority',
  'reward',
  'launchCost',
  'crossReview',
  'reviewSignal',
  'jobCost',
  'workMarket',
  'routeShadow',
] as const;
export type TuneWeightsSourceName = (typeof TUNE_WEIGHTS_SOURCE_NAMES)[number];

/**
 * One side source's read state for the fold — the union of the
 * vocabularies the joined reads actually report: the tail reads'
 * LedgerTailState plus 'too-large' (revert_ledger's whole-file read),
 * the authority join's AuthorityJoinState and the lane-scores
 * projection's LaneScoresRead state. `truncated` marks a bounded-tail
 * read that clipped older bytes outside the returned window; the
 * whole-file reads (eval, revert_ledger, authority) always report
 * false.
 */
export type TuneWeightsSourceState =
  | LedgerReadState
  | AuthorityJoinState
  | LaneScoresRead['state'];

export interface TuneWeightsSourceRead {
  state: TuneWeightsSourceState;
  truncated: boolean;
}

/**
 * The side-source states that signal: a present-but-broken file is
 * never a designed absence, while 'missing' may simply mean the
 * channel has no evidence yet — the learn-propose convention. The
 * set is the flat union of every joined read's vocabulary
 * ('unreadable'/'not-file'/'too-large' on the tail and whole-file
 * reads, 'broken' on the authority chain, 'degraded' on the
 * lane-scores projection); a state a source cannot report simply
 * never occurs, so no per-source vocabulary table is needed. The
 * pass journal classifies 'src-<name>-<state>' signals against it
 * and the pass backlog parses them back — one constant, both sides.
 */
export const TUNE_WEIGHTS_ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set([
  'unreadable',
  'not-file',
  'too-large',
  'broken',
  'degraded',
]);
