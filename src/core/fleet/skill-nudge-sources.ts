/**
 * skill-nudge-sources.ts — the evidence-ledger contract
 * syncSkillNudgesFromJobsLedger reports, in a leaf module with no
 * runtime imports.
 *
 * The four names are the fold's whole source vocabulary: the pass
 * journal (improve/skill-nudge-pass-journal.ts) classifies
 * 'src-<name>-<state>' signals in this order and the backlog fold
 * (improve/skill-nudge-pass-backlog.ts) parses them back. Keeping the
 * contract here — type-only imports only, so this module adds no
 * runtime edge — lets those discovery feeds name the sources without
 * pulling fleet/skill-nudge.js's module graph (and its skill-records /
 * post-merge-credit authority surface) into the improve-discovery
 * import closure. skill-nudge.ts re-exports the same bindings, so
 * consumers keep one import site.
 */
import type { LedgerTailState } from '../router/outcomes.js';

/** The four evidence ledgers the fold reads, in report order. */
export const SKILL_NUDGE_SOURCE_NAMES = ['jobs', 'dispatchEvents', 'jobStops', 'stuckJobs'] as const;
export type SkillNudgeSourceName = (typeof SKILL_NUDGE_SOURCE_NAMES)[number];

/**
 * One evidence ledger's read state for the fold — the same
 * LedgerTailState vocabulary readLedgerTail reports, so 'missing',
 * 'unreadable' and 'not-file' are distinct answers instead of the
 * single null the fold's private tail read used to collapse them
 * into. `truncated` marks a tail read that clipped older bytes outside
 * the returned window.
 */
export interface SkillNudgeSourceRead {
  state: LedgerTailState;
  truncated: boolean;
}
