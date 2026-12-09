/**
 * propose-sources.ts — the evidence-ledger contract proposeHarnessChanges
 * reports, in a leaf module with no runtime imports.
 *
 * The eight names are the fold's whole source vocabulary: the pass
 * journal (improve/learn-propose-pass-journal.ts) classifies
 * 'src-<name>-<state>' signals in this order and the backlog fold
 * (improve/learn-propose-pass-backlog.ts) parses them back. Keeping the
 * contract here — type-only imports only, so this module adds no runtime
 * edge — lets those discovery feeds name the sources without pulling
 * learn/propose.js's module graph (and its authority surface) into the
 * improve-discovery import closure. propose.ts re-exports the same
 * bindings, so consumers keep one import site.
 */
import type { LedgerTailState } from '../router/outcomes.js';

/** The eight evidence ledgers the fold reads, in report order. */
export const PROPOSE_SOURCE_NAMES = ['jobs', 'dispatchEvents', 'jobStops', 'stuckJobs', 'redMaster', 'crossReview', 'mergeEvents', 'emptyTags'] as const;
export type ProposeSourceName = (typeof PROPOSE_SOURCE_NAMES)[number];

/**
 * One evidence ledger's read state for the fold — the same
 * LedgerTailState vocabulary readLedgerTail reports, so 'missing',
 * 'unreadable', 'not-file' and a truncated 'read' are distinct
 * answers instead of the single null the fold's private tail read
 * used to collapse them into. `truncated` marks a tail read that
 * clipped older bytes outside the returned window.
 */
export interface ProposeSourceRead {
  state: LedgerTailState;
  truncated: boolean;
}
