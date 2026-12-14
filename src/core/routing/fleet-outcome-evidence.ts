/**
 * fleet-outcome-evidence.ts — the optional side-ledger evidence bundle
 * `learnFleetOutcomes` consumes beside the dispatch log and jobs ledger.
 *
 * Every full-evidence caller of the outcome fold — `phm fleet outcomes`,
 * `phm improve discover`'s fleet-learning backlog items and the fleet
 * context pack — reads the same four journals and folds them the same
 * way before handing the maps to `learnFleetOutcomes`:
 *
 *  - `<runsDir>/metrics/merge-events.jsonl` — `foldMergeEvents`' per-PR
 *    merge-queue friction map (the dirty/fixup patterns' evidence) and
 *    `foldMergeEventsCiFirstPass`'s resolved CI first-pass verdicts (the
 *    ci-failure pattern's evidence), both from one bounded tail so a
 *    cut tail withholds true verdicts exactly like every sibling read.
 *  - `<runsDir>/metrics/red-master.jsonl` — `redMasterBreakageKeys`'
 *    standing `owner/repo#n` culprit set under the merge-bisect tail
 *    bound (the breakage pattern's fix-forward evidence).
 *  - `<runsDir>/metrics/empty-tags.jsonl` — `foldEmptyTags`' per-job WHY
 *    tag map (the pool-cap named-cause evidence).
 *  - `<ashlr home>/fleet/cross-review.jsonl` — `foldCrossReviewRejectEvidence`'
 *    per-PR newest reject stamps and recorded reason codes (the
 *    review-reject pattern's evidence).
 *    The journal lives under the ASHLR home root, not the runs dir, so
 *    its default follows `ashlrHome()` — `$ASHLR_HOME` honored, resolved
 *    per call — exactly like `phm fleet outcomes --cross-review`.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - Read-only and bounded. Each journal is read once through
 *    `readLedgerTail`'s no-follow bounded tail (the red-master journal
 *    under `MERGE_BISECT_TAIL_BYTES`, the same bound the merge-bisect
 *    backlog applies); nothing is written and no network is touched.
 *  - Each source degrades independently. A missing or unreadable
 *    journal contributes its empty value — null map or empty set —
 *    and `learnFleetOutcomes` treats absent evidence as "changes
 *    nothing", never a zeroed guess. One broken journal cannot darken
 *    the others.
 *  - Path overrides name one journal each; the defaults resolve the
 *    runs dir as `$ASHLR_RUNS_DIR`, else `<homeDir>/.ashlr-runs` with
 *    `homeDir` defaulting to `os.homedir()` — the resolution
 *    `phm fleet outcomes` and `phm improve discover` already apply.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ashlrHome } from '../cloud/store.js';
import {
  MERGE_BISECT_TAIL_BYTES,
  redMasterBreakageKeys,
  RED_MASTER_JOURNAL_RELATIVE,
} from '../improve/merge-bisect-backlog.js';
import {
  foldCrossReviewRejectEvidence,
  foldEmptyTags,
  foldMergeEvents,
  foldMergeEventsCiFirstPass,
  readLedgerTail,
  ROUTER_CROSS_REVIEW_LEDGER_RELATIVE,
  ROUTER_EMPTY_TAGS_LEDGER_RELATIVE,
  ROUTER_MERGE_EVENTS_LEDGER_RELATIVE,
  type MergeQueueEvidence,
} from '../router/outcomes.js';

export interface FleetOutcomeEvidenceOptions {
  /** Runs dir holding the metrics journals; default `$ASHLR_RUNS_DIR` else `<homeDir>/.ashlr-runs`. */
  runsDir?: string;
  /** Home the runs-dir default joins onto (default `os.homedir()`). */
  homeDir?: string;
  /** Merge-events ledger override (default `<runsDir>/metrics/merge-events.jsonl`). */
  mergeEventsPath?: string;
  /** Red-master journal override (default `<runsDir>/metrics/red-master.jsonl`). */
  redMasterPath?: string;
  /** Empty-tags ledger override (default `<runsDir>/metrics/empty-tags.jsonl`). */
  emptyTagsPath?: string;
  /** Cross-review journal override (default `<ashlr home>/fleet/cross-review.jsonl`). */
  crossReviewPath?: string;
  /** Clock for the CI first-pass coverage bound (default `Date.now()`). */
  nowMs?: number;
}

export interface FleetOutcomeEvidence {
  /** `foldMergeEvents` per-PR friction map; null when the journal is missing or unreadable. */
  mergeQueue: ReadonlyMap<string, MergeQueueEvidence> | null;
  /** `foldMergeEventsCiFirstPass` resolved verdicts; null under the same unreadable condition. */
  ciFirstPass: ReadonlyMap<string, boolean> | null;
  /** Standing breakage `owner/repo#n` keys; empty when the journal is missing or unreadable. */
  breakagePrKeys: ReadonlySet<string>;
  /** `foldEmptyTags` per-job WHY tags; null when the journal is missing or unreadable. */
  emptyTags: ReadonlyMap<string, string> | null;
  /** Per-PR newest cross-review reject stamps (`owner/repo#n` → epoch ms); null when the journal is missing or unreadable. */
  reviewRejects: ReadonlyMap<string, number> | null;
  /** The same rejects' recorded reason codes per PR (`owner/repo#n` → codes or null); null under the same unreadable condition. */
  reviewRejectReasons: ReadonlyMap<string, readonly string[] | null> | null;
}

/**
 * The cross-review journal's default path, or null when no ASHLR home
 * resolves — `ashlrHome()` throws rather than guessing a cwd-relative
 * state root, and an unresolvable home means no cross-review evidence,
 * not a failed read.
 */
function defaultCrossReviewPath(): string | null {
  try {
    return join(ashlrHome(), ROUTER_CROSS_REVIEW_LEDGER_RELATIVE);
  } catch {
    return null;
  }
}

/**
 * Read and fold the four side journals `learnFleetOutcomes`'s optional
 * evidence arguments consume. Every source resolves independently —
 * callers may pass all, some or none of the path overrides, and each
 * unreadable journal contributes its empty value rather than failing
 * the read.
 */
export async function readFleetOutcomeEvidence(
  opts: FleetOutcomeEvidenceOptions = {},
): Promise<FleetOutcomeEvidence> {
  const home = opts.homeDir ?? homedir();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
  const crossReviewPath = opts.crossReviewPath ?? defaultCrossReviewPath();
  const [mergeEvents, redMaster, emptyTags, crossReview] = await Promise.all([
    readLedgerTail(opts.mergeEventsPath ?? join(runsDir, ROUTER_MERGE_EVENTS_LEDGER_RELATIVE)),
    readLedgerTail(opts.redMasterPath ?? join(runsDir, RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES),
    readLedgerTail(opts.emptyTagsPath ?? join(runsDir, ROUTER_EMPTY_TAGS_LEDGER_RELATIVE)),
    crossReviewPath === null ? Promise.resolve(null) : readLedgerTail(crossReviewPath),
  ]);
  const throughMs = opts.nowMs ?? Date.now();
  // One fold of the cross-review tail yields both review-reject maps —
  // the causality stamp and the verdict's own recorded reason codes —
  // so the two views can never disagree about which PRs rejected.
  const rejectEvidence = crossReview !== null && crossReview.state === 'read'
    ? foldCrossReviewRejectEvidence(crossReview.text)
    : null;
  return {
    mergeQueue: mergeEvents.state === 'read' ? foldMergeEvents(mergeEvents.text) : null,
    ciFirstPass: mergeEvents.state === 'read'
      ? foldMergeEventsCiFirstPass(mergeEvents.text, { truncated: mergeEvents.truncated, throughMs })
      : null,
    breakagePrKeys: redMaster.state === 'read' ? redMasterBreakageKeys(redMaster.text) : new Set<string>(),
    emptyTags: emptyTags.state === 'read' ? foldEmptyTags(emptyTags.text) : null,
    reviewRejects: rejectEvidence === null
      ? null
      : new Map([...rejectEvidence].map(([key, evidence]): [string, number] => [key, evidence.at])),
    reviewRejectReasons: rejectEvidence === null
      ? null
      : new Map([...rejectEvidence].map(([key, evidence]): [string, readonly string[] | null] => [key, evidence.reasons])),
  };
}
