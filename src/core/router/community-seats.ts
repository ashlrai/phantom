/**
 * community-seats.ts — bounded read of the outside-PR outcome journal for
 * the advisory router-weight report's community-seat section.
 *
 * Community-scale RSI: outside contributors and their agents open PRs on
 * fleet repos, but the fleet's own ledgers (jobs.jsonl, work-market.jsonl)
 * only see `codex-bridge/*` work — a merged outside PR never becomes a
 * router outcome and never reaches the (work_class, lane) weight
 * proposals. The cloud scheduler's hourly improve sync already journals
 * what src/core/fleet/outside-pr-outcomes.ts measures — merged non-fleet
 * PRs per fleet repo joined to the standing revert set — as
 * fleet.outside-pr-outcome.v1 rows in
 * <runs>/metrics/outside-pr-outcomes.jsonl (contract:
 * src/core/fleet/outside-pr-outcome-ledger.ts). Until now the journal's
 * only folds were `phm fleet outside-outcomes` (a live gh read) and the
 * improve backlog's recurring-revert cells — a community seat whose
 * merges mostly held was invisible to the surface that proposes router
 * weights.
 *
 * This module folds the journal's newest-per-PR outcome rows into
 * per-attributed-agent tallies — the community-seat outcome evidence the
 * weight report carries beside its lane proposals. It is advisory
 * context only: outside PRs carry no lane or work_class, so they can
 * never enter a (work_class, lane) proposal group; the section exists so
 * the same report that moves fleet weights also shows which recorded
 * outside-agent conventions produce merges that hold versus merges that
 * get reverted.
 *
 * Honesty rules (same stance as outcomes.ts and outside-pr-backlog.ts):
 *   - Read-only. The journal is read through readLedgerTail's bounded
 *     no-follow tail read and parsed by parseOutsidePrOutcomeJournal;
 *     nothing is written and no network or gh call is made. A missing
 *     journal is state 'missing' — no sync has recorded outcomes yet, a
 *     clean empty source, not a guess.
 *   - Agent is recorded attribution only. Journal rows carry the
 *     product the sync's recorded evidence matched — branch/login
 *     convention first, else the body's declared "Agent used:" line —
 *     or null for the unattributed bucket — an honest unknown, never a
 *     guess. `model` is the seat's single declared model label when every
 *     in-window row recorded the same one — author-declared "Agent used:"
 *     evidence, never a gh-verified claim.
 *   - 'unknown' never counts as held or reverted. A revert verdict is
 *     'yes' only when the standing revert ledger positively matched the
 *     PR; 'unknown' tallies separately and never moves a rate.
 *   - Production-ref evidence gates 'kept'. The standing revert ledger
 *     scans default-branch history only, so a merge's held/reverted
 *     verdict is verifiable only when the journaled `baseIsDefault`
 *     records the merge targeted the repo's default branch. A row
 *     journaled `baseIsDefault: false` — recorded evidence it merged
 *     into a non-default branch — tallies `unknown`: the merge is real
 *     and still counts in `prs`, but its standing is unverifiable,
 *     never a guessed held. `baseIsDefault: null` (the sync's
 *     default-branch read failed or the row predates the field) keeps
 *     the journaled verdict — absent evidence never reclassifies
 *     recorded evidence, the same rule every other null field keeps.
 *   - Latency, review and CI evidence stay honest. `ttm_known` counts
 *     only merges whose journaled `createdAt` parses at or before
 *     `mergedAt`; `reviews_known` counts only rows carrying a journaled
 *     `reviews` object — pre-fields rows read as unknown, never as
 *     unreviewed or zero-latency. `unreviewed` is a real gh signal
 *     (latestReviews empty), distinct from evidence never captured.
 *     `ci_known` counts only rows carrying a journaled `ci` verdict —
 *     the check-rollup outcome the sync's bounded per-PR `gh pr view`
 *     read recorded; 'none' inside that vocabulary is a real empty
 *     rollup (no CI ran), while a null `ci` (pre-fields rows, a failed
 *     or capped read) never counts toward any verdict.
 *   - Closures count beside merges. The journal's
 *     `fleet.outside-pr-closed.v1` rows — outside PRs closed WITHOUT
 *     merging, the outcome a merge scan cannot see — fold into each
 *     seat's `closed` tally windowed on `closedAt` with the same
 *     bounds, so a community seat whose contributions keep being
 *     closed unmerged is visible here and not only in the improve
 *     backlog. A close→reopen→merge lifecycle leaves both rows; the
 *     merge is the later truth, so a closure whose same-key merge
 *     stamp parses at or after its `closedAt` never counts — the same
 *     supersede rule outside-pr-closed-backlog.ts applies. gh records
 *     no who-or-why on a close, so `closed` is honest
 *     closed-without-merging evidence, never a rejection verdict.
 *     `closed_ttc_known`/`closed_ttc_minutes_mean` carry the
 *     open→close latency over closures whose `createdAt` parses at or
 *     before `closedAt`, the same honest-denominator rule `ttm` follows.
 *     The closure rows' journaled `reviews`/`ci`/`diff` evidence folds
 *     under the `closed_reviews_*`/`closed_ci_*`/`closed_diff_*` fields
 *     with the same denominators the merge side uses — a seat whose
 *     PRs keep closing unmerged on failing checks or standing
 *     changes-requested reviews reads as exactly that, while
 *     pre-fields closures stay honest unknowns, never guessed zeros.
 *   - Diff size stays honest the same way. `diff_known` counts only
 *     rows carrying a journaled `diff` triple — gh's recorded
 *     additions/deletions/changedFiles, frozen at merge; pre-fields
 *     rows and malformed records never count, and
 *     `diff_lines_mean`/`diff_files_mean` are means over that
 *     denominator (null when it is empty), never guessed zeros.
 *   - Area labels stay honest the same way. `foldCommunityAreas`
 *     folds the journaled `areas` lists — the directory-surface
 *     labels the sync's bounded per-PR files read derives through
 *     pr-areas.ts — into per-area kept/reverted/unknown/closed
 *     tallies over the identical window and supersede cohort. A
 *     multi-area submission counts once per label (cells are
 *     "touching" counts, not a partition); `areas === null` tallies
 *     `unknown` (evidence never captured) while the recorded `[]`
 *     tallies `empty` (gh's read succeeded and named no directory
 *     surface) — the same missing-vs-empty split every other field
 *     keeps.
 *   - Windowed on the event stamp. mergedAt is when the outside PR
 *     landed and closedAt when it closed unmerged — the same evidence
 *     clocks the improve folds apply; rows whose stamp does not parse
 *     or sits past the evaluation-time skew cannot prove they are
 *     inside the window and are skipped.
 *   - Coverage is stated, not implied. The newest scan row's gh source
 *     state, revert-ledger state, per-repo read health and receipt
 *     timestamp ride along as `coverage` — the `at` the sync journaled
 *     is the only freshness signal the tallies carry, so a collection
 *     pass that went dark reads as its last receipt's age, never as a
 *     fresh quiet window; a truncated tail or ignored lines mark every
 *     count a recorded floor ("at least"), matching the sibling feeds'
 *     rule.
 *   - Nothing here routes, weights or applies anything — the tallies are
 *     reported as evidence context only.
 */
import {
  outsidePrJournalKey,
  outsidePrOutcomeJournalPath,
  outsidePrStandingVerdict,
  parseOutsidePrOutcomeJournal,
  type OutsidePrClosedJournalRow,
  type OutsidePrOutcomeJournalRow,
  type OutsidePrScanJournalRow,
} from '../fleet/outside-pr-outcome-ledger.js';
import { wilsonInterval } from '../eval/router-eval.js';
import { readLedgerTail, resolveRouterRunsDir, type LedgerTailState } from './outcomes.js';

/** Journal tail cap — the same 8 MiB bound the improve fold's dedup read applies. */
export const COMMUNITY_SEATS_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
/**
 * Default evidence window in days — the outcome read's own window
 * (ListOutsidePrOutcomesOptions.days default), so the seats section
 * covers the same cohort `phm fleet outside-outcomes` reports live.
 */
export const COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS = 30;
const COMMUNITY_SEATS_MAX_WINDOW_DAYS = 365;
/**
 * Future-skew ceiling on mergedAt stamps — the sibling feeds' one-minute
 * tolerance for clock drift between the recording host and the merge
 * timestamp's source.
 */
const COMMUNITY_SEATS_FUTURE_SKEW_MS = 60_000;
/** Defensive bound on distinct agent buckets reported. */
const COMMUNITY_SEATS_MAX_SEATS = 32;
/** Repo names quoted per coverage note; the scan lists at most MAX_REPOS upstream. */
const COMMUNITY_SEATS_MAX_DEGRADED_REPOS = 8;
/** Most area cells one fold returns; distinct recorded labels stay far below this in practice. */
export const COMMUNITY_SEATS_MAX_AREA_CELLS = 24;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Journal-tail read states; readLedgerTail never returns 'too-large' (the tail is always bounded). */
export type CommunitySeatsState = LedgerTailState;

/** One attributed agent's in-window outside-PR tallies. */
export interface CommunitySeatOutcome {
  /**
   * Agent product recorded evidence attributes the merges to —
   * branch/login convention first, else the body's declared "Agent
   * used:" line; null is the unattributed bucket — nothing recorded
   * matched, an honest unknown rather than a guess.
   */
  agent: string | null;
  /**
   * The seat's declared model label when every in-window submission
   * attributed to it — merges and counted closures alike — recorded
   * the same one. A submission whose journaled `model` is null
   * recorded no usable declaration, so a seat whose rows disagree or
   * only partly declare a label reports null — an honest unknown
   * rather than a partial read presented as unanimous. The label is
   * the "Agent used:" declaration's parenthesized aside,
   * author-declared evidence never a gh-verified claim.
   */
  model: string | null;
  /**
   * In-window merges carrying a journaled `model` label — the merge
   * side's model-coverage denominator, the same `_known` rule
   * `reviews_known`/`ci_known`/`diff_known` follow. A null `model`
   * (pre-fields rows, gh gaps, undeclared or inconsistent "Agent
   * used:" asides) never counts.
   */
  model_known: number;
  /** Distinct repositories the seat's in-window merges and closures touched. */
  repos: number;
  /** In-window merged outside PRs across all verdicts. */
  prs: number;
  /** Merges carrying a standing revert verdict ('yes'). */
  reverted: number;
  /**
   * Merges standing without a revert verdict ('no') whose journaled
   * `baseIsDefault` is not false — a positively-recorded non-default
   * merge's 'no' is unverifiable (the revert ledger scans
   * default-branch history only) and tallies `unknown` instead.
   */
  kept: number;
  /**
   * Merges whose standing verdict is unverifiable — the journaled
   * revert verdict read 'unknown', or `baseIsDefault === false`
   * recorded the merge targeted a non-default branch. Tallied, never
   * toward kept or reverted.
   */
  unknown: number;
  /**
   * Merge durability over the seat's resolved outside merges, comparable to
   * a fleet group's `durability`: `resolved` is kept+reverted — the journal
   * records no regressed or follow-up verdict for outside PRs, and 'unknown'
   * never enters the denominator. `rate` is kept/resolved and `ci95` the
   * Wilson interval on that proportion; both are null when resolved is 0
   * (every merge unknown or none recorded), an honest unknown rather than 0.
   */
  durability: { resolved: number; rate: number | null; ci95: [number, number] | null };
  /**
   * In-window outside PRs closed without merging attributed to the
   * seat. gh records no who-or-why on a close, so this is honest
   * closed-unmerged evidence, never a rejection verdict; a closure
   * superseded by a same-key merge (mergedAt at or after closedAt)
   * never counts.
   */
  closed: number;
  /**
   * Closures whose journaled createdAt parses at or before closedAt —
   * the open→close latency denominator. Rows lacking a usable
   * createdAt never count.
   */
  closed_ttc_known: number;
  /** Mean open→close minutes over closed_ttc_known, one decimal; null when closed_ttc_known is 0. */
  closed_ttc_minutes_mean: number | null;
  /** Closures counted toward `closed` carrying a journaled reviews object — the closure-side review-evidence denominator. */
  closed_reviews_known: number;
  /** closed_reviews_known closures with at least one recorded reviewer (latestReviews non-empty). */
  closed_reviewed: number;
  /** closed_reviews_known closures gh returned with zero reviews — a real unreviewed signal, not missing evidence. */
  closed_unreviewed: number;
  /** closed_reviews_known closures whose reviewDecision is APPROVED. */
  closed_approved: number;
  /** closed_reviews_known closures whose reviewDecision is CHANGES_REQUESTED. */
  closed_changes_requested: number;
  /** closed_reviews_known closures whose reviewDecision is REVIEW_REQUIRED. */
  closed_review_required: number;
  /**
   * Closures counted toward `closed` carrying a journaled `ci` verdict —
   * the closure-side CI-evidence denominator. A null `ci` never counts,
   * matching the merge-side rule.
   */
  closed_ci_known: number;
  /** closed_ci_known closures whose head checks all passed ('success'). */
  closed_ci_passed: number;
  /** closed_ci_known closures with at least one failed head check ('failure'). */
  closed_ci_failed: number;
  /** closed_ci_known closures whose head checks were still incomplete ('pending'). */
  closed_ci_pending: number;
  /** closed_ci_known closures gh returned an empty rollup for — a real no-CI signal ('none'). */
  closed_ci_none: number;
  /**
   * Closures counted toward `closed` carrying a journaled `diff` triple —
   * the closure-side diff-size denominator. A null or malformed `diff`
   * never counts, matching the merge-side rule.
   */
  closed_diff_known: number;
  /** Mean additions+deletions lines over closed_diff_known, one decimal; null when closed_diff_known is 0. */
  closed_diff_lines_mean: number | null;
  /** Mean changedFiles over closed_diff_known, one decimal; null when closed_diff_known is 0. */
  closed_diff_files_mean: number | null;
  /**
   * Counted closures carrying a journaled `model` label — the closure
   * side's model-coverage denominator, matching `closed_reviews_known`/
   * `closed_ci_known`/`closed_diff_known`. A superseded closure and a
   * null `model` never count.
   */
  closed_model_known: number;
  /**
   * Merges whose journaled createdAt parses at or before mergedAt — the
   * open→merge latency denominator. Rows lacking a usable createdAt
   * (pre-fields rows, gh gaps) never count.
   */
  ttm_known: number;
  /** Mean open→merge minutes over ttm_known, one decimal; null when ttm_known is 0. */
  ttm_minutes_mean: number | null;
  /** Merges carrying a journaled reviews object — the review-evidence denominator. */
  reviews_known: number;
  /** reviews_known rows with at least one recorded reviewer (latestReviews non-empty). */
  reviewed: number;
  /** reviews_known rows gh returned with zero reviews — a real unreviewed signal, not missing evidence. */
  unreviewed: number;
  /** reviews_known rows whose reviewDecision is APPROVED. */
  approved: number;
  /** reviews_known rows whose reviewDecision is CHANGES_REQUESTED. */
  changes_requested: number;
  /** reviews_known rows whose reviewDecision is REVIEW_REQUIRED. */
  review_required: number;
  /**
   * Merges carrying a journaled `ci` verdict — the CI-evidence
   * denominator. Rows with a null `ci` (pre-fields rows, a failed or
   * capped per-PR read) never count, matching the reviews rule.
   */
  ci_known: number;
  /** ci_known rows whose head checks all passed ('success'). */
  ci_passed: number;
  /** ci_known rows with at least one failed head check ('failure'). */
  ci_failed: number;
  /** ci_known rows whose head checks were still incomplete ('pending'). */
  ci_pending: number;
  /** ci_known rows gh returned an empty rollup for — a real no-CI signal ('none'). */
  ci_none: number;
  /**
   * Merges carrying a journaled `diff` triple — gh's recorded
   * additions/deletions/changedFiles merge size, frozen at merge. Rows
   * journaled before the field existed, gh rows missing it, and
   * malformed records never count.
   */
  diff_known: number;
  /** Mean additions+deletions lines over diff_known, one decimal; null when diff_known is 0. */
  diff_lines_mean: number | null;
  /** Mean changedFiles over diff_known, one decimal; null when diff_known is 0. */
  diff_files_mean: number | null;
}

/**
 * One recorded area label's in-window community tallies — the
 * directory-surface evidence the sync's bounded per-PR `gh pr view`
 * files read derives through pr-areas.ts (the same label vocabulary the
 * fleet channel's batch `area` and telemetry's `PrRef.areas` share).
 * Area cells aggregate across every attributed seat: the question they
 * answer is where outside submissions land and whether those merges
 * hold, not which agent sent them (the seat rows carry that).
 */
export interface CommunityAreaOutcome {
  /** The recorded area label, e.g. 'src/core' or 'docs/guide'. */
  area: string;
  /**
   * Distinct agent buckets whose in-window submissions touched the
   * area — the seat fold's `agent` key, where null is the
   * unattributed bucket counted once like any other seat.
   */
  agents: number;
  /**
   * In-window merges touching the area. A merge whose journaled
   * `areas` lists several labels counts once per label — these cells
   * are "submissions touching the area", not a partition, so `prs`
   * across cells can sum past the seats' merge total.
   */
  prs: number;
  /** Merges touching the area standing without a revert verdict ('no') whose journaled `baseIsDefault` is not false — a non-default-base merge's 'no' is unverifiable and tallies `unknown`. */
  kept: number;
  /** Merges touching the area carrying a standing 'yes' revert verdict. */
  reverted: number;
  /** Merges touching the area whose standing verdict is unverifiable — journaled 'unknown', or `baseIsDefault === false` recorded a non-default base the default-branch revert ledger cannot verify. */
  unknown: number;
  /**
   * Non-superseded in-window closures touching the area — the same
   * close→reopen→merge supersede rule the seat fold applies, so a
   * closure a later in-window merge postdates never counts.
   */
  closed: number;
}

/**
 * The area-evidence split over the same in-window submission cohort
 * the seat tallies count (in-window merges plus non-superseded
 * closures). `cells` covers submissions whose journaled `areas`
 * listed labels; `unknown` counts submissions whose `areas` was null —
 * pre-fields rows, a failed or capped evidence read, the honest
 * missing-evidence bucket; `empty` counts submissions whose `areas`
 * was the recorded `[]` — gh's files read succeeded and named no
 * directory surface, a real answer distinct from unknown. The three
 * never overlap and together cover every counted submission.
 */
export interface CommunityAreaTally {
  /** Per-area cells, most submissions (prs + closed) first; empty when no submission carried labels. */
  cells: CommunityAreaOutcome[];
  /** Counted submissions with `areas === null`; null unless the journal read state is 'read'. */
  unknown: number | null;
  /** Counted submissions with `areas === []`; null unless the journal read state is 'read'. */
  empty: number | null;
}

/** Coverage context from the journal's newest scan receipt; null when none parsed. */
export interface CommunitySeatsCoverage {
  /**
   * The scan receipt's journaled `at` — when the sync last collected
   * outside-PR evidence. The tallies' window bounds PR event stamps, not
   * collection time: a pass that stopped running leaves this stamp
   * behind while seat counts keep reading as current, so the receipt's
   * own age is the freshness signal the report owes the reader.
   */
  scan_at: string;
  /** The scan's gh source state; 'missing'/'degraded' means coverage may be partial. */
  source_state: 'healthy' | 'missing' | 'degraded';
  /** The scan's standing revert-ledger state; anything but 'read' marks every verdict 'unknown'. */
  revert_ledger: 'read' | 'missing' | 'unreadable';
  /** Repos whose scan read was degraded or hit gh's result limit, sorted, bounded. */
  degraded_repos: string[];
}

export interface OutsidePrCommunitySeatsRead {
  state: CommunitySeatsState;
  path: string;
  /** True when the retained tail was cut — seat counts cover the newest bytes only. */
  truncated: boolean;
  /** Journal lines the parser rejected; null unless state==='read'. */
  ignored_rows: number | null;
  /** Evidence window the seat tallies were folded under, in days. */
  window_days: number;
  /** ISO window start the fold applied (now - window_days). */
  since: string;
  /** Per attributed-agent tallies, most recorded submissions (merges plus non-superseded closures) first; empty unless state==='read'. */
  seats: CommunitySeatOutcome[];
  /**
   * Per-area tallies across the same in-window submission cohort — the
   * journaled `areas` labels the sync's bounded per-PR evidence read
   * derived, folded under the identical window and closure-supersede
   * rules the seat tallies use. Advisory context like `seats`: outside
   * PRs carry no lane/work_class, so area cells never enter a proposal
   * group. On non-'read' states the tally reports empty cells with
   * null counts — unmeasured, never a guessed zero.
   */
  areas: CommunityAreaTally;
  /** Newest scan receipt's coverage fields incl. its journaled `at`; null when no scan row parsed or state!=='read'. */
  coverage: CommunitySeatsCoverage | null;
}

const mergedMs = (row: OutsidePrOutcomeJournalRow): number => Date.parse(row.mergedAt);
const closedMs = (row: OutsidePrClosedJournalRow): number => Date.parse(row.closedAt);
const createdMs = (row: { createdAt: string | null }): number => (row.createdAt === null ? NaN : Date.parse(row.createdAt));

/**
 * Pure: fold the journal's newest-per-PR outcome and closure rows into
 * per-agent cells. Only events inside the window count — before its
 * start or past the evaluation time plus the future-skew tolerance,
 * which is corrupt evidence that never reaches a cell; rows whose
 * mergedAt/closedAt does not parse are skipped the same way. 'unknown'
 * verdicts tally as context and never toward kept or reverted, and a
 * merge journaled `baseIsDefault: false` joins them — recorded evidence
 * it targeted a non-default branch leaves its 'no' verdict unverifiable
 * against the default-branch revert ledger, so it can never claim kept.
 * Open→merge and open→close minutes count only when both stamps parse
 * and the PR did not "open" after the event; review tallies count only
 * rows carrying a journaled reviews object. A closure superseded by a
 * same-key in-window merge (mergedAt at or after closedAt) is stale
 * evidence and never counts — the same rule the improve backlog's
 * closure fold applies. The seat `model` resolves only when every
 * counted submission — merges and non-superseded closures alike —
 * recorded the same journaled label; `model_known`/`closed_model_known`
 * carry the per-side coverage so a partly-declared seat reads as the
 * unknown it is, never as a unanimous label.
 */
export function foldCommunitySeats(
  rows: readonly OutsidePrOutcomeJournalRow[],
  closures: readonly OutsidePrClosedJournalRow[],
  opts: { nowMs: number; windowDays: number },
): CommunitySeatOutcome[] {
  const sinceMs = opts.nowMs - opts.windowDays * DAY_MS;
  const untilMs = opts.nowMs + COMMUNITY_SEATS_FUTURE_SKEW_MS;
  const byAgent = new Map<string | null, {
    prs: number; reverted: number; kept: number; unknown: number; closed: number;
    closedTtcKnown: number; closedTtcMinutes: number; repos: Set<string>;
    closedReviewsKnown: number; closedReviewed: number; closedUnreviewed: number;
    closedApproved: number; closedChangesRequested: number; closedReviewRequired: number;
    closedCiKnown: number; closedCiPassed: number; closedCiFailed: number; closedCiPending: number; closedCiNone: number;
    closedDiffKnown: number; closedDiffLines: number; closedDiffFiles: number;
    closedModelKnown: number;
    ttmKnown: number; ttmMinutes: number;
    reviewsKnown: number; reviewed: number; unreviewed: number;
    approved: number; changesRequested: number; reviewRequired: number;
    ciKnown: number; ciPassed: number; ciFailed: number; ciPending: number; ciNone: number;
    diffKnown: number; diffLines: number; diffFiles: number;
    modelKnown: number;
    models: Set<string | null>;
  }>();
  const cellFor = (agent: string | null) => {
    const cell = byAgent.get(agent) ?? {
      prs: 0, reverted: 0, kept: 0, unknown: 0, closed: 0,
      closedTtcKnown: 0, closedTtcMinutes: 0, repos: new Set<string>(),
      closedReviewsKnown: 0, closedReviewed: 0, closedUnreviewed: 0,
      closedApproved: 0, closedChangesRequested: 0, closedReviewRequired: 0,
      closedCiKnown: 0, closedCiPassed: 0, closedCiFailed: 0, closedCiPending: 0, closedCiNone: 0,
      closedDiffKnown: 0, closedDiffLines: 0, closedDiffFiles: 0,
      closedModelKnown: 0,
      ttmKnown: 0, ttmMinutes: 0,
      reviewsKnown: 0, reviewed: 0, unreviewed: 0,
      approved: 0, changesRequested: 0, reviewRequired: 0,
      ciKnown: 0, ciPassed: 0, ciFailed: 0, ciPending: 0, ciNone: 0,
      diffKnown: 0, diffLines: 0, diffFiles: 0,
      modelKnown: 0,
      models: new Set<string | null>(),
    };
    byAgent.set(agent, cell);
    return cell;
  };
  // In-window merge stamps per PR key: the supersede evidence a closure
  // is checked against. Only in-window merges qualify — the same bound
  // the improve fold applies, so an out-of-window or corrupt merge
  // stamp can never hide a real closure.
  const mergedAtByKey = new Map<string, number>();
  for (const row of rows) {
    const mergedAtMs = mergedMs(row);
    if (!Number.isFinite(mergedAtMs) || mergedAtMs < sinceMs || mergedAtMs > untilMs) continue;
    mergedAtByKey.set(outsidePrJournalKey(row.repo, row.number), mergedAtMs);
    const cell = cellFor(row.agent);
    cell.prs += 1;
    cell.repos.add(row.repo);
    // The models set keeps nulls: a row that recorded no declaration is
    // evidence the seat's label is not unanimous, not an absent vote.
    cell.models.add(row.model);
    if (row.model !== null) cell.modelKnown += 1;
    cell[outsidePrStandingVerdict(row)] += 1;
    const openedMs = createdMs(row);
    if (Number.isFinite(openedMs) && openedMs <= mergedAtMs) {
      cell.ttmKnown += 1;
      cell.ttmMinutes += (mergedAtMs - openedMs) / 60_000;
    }
    if (row.reviews !== null) {
      cell.reviewsKnown += 1;
      if (row.reviews.latest > 0) cell.reviewed += 1;
      else cell.unreviewed += 1;
      if (row.reviews.decision === 'APPROVED') cell.approved += 1;
      else if (row.reviews.decision === 'CHANGES_REQUESTED') cell.changesRequested += 1;
      else if (row.reviews.decision === 'REVIEW_REQUIRED') cell.reviewRequired += 1;
    }
    if (row.ci !== null) {
      cell.ciKnown += 1;
      if (row.ci === 'success') cell.ciPassed += 1;
      else if (row.ci === 'failure') cell.ciFailed += 1;
      else if (row.ci === 'pending') cell.ciPending += 1;
      else if (row.ci === 'none') cell.ciNone += 1;
    }
    if (row.diff !== null) {
      cell.diffKnown += 1;
      cell.diffLines += row.diff.additions + row.diff.deletions;
      cell.diffFiles += row.diff.changedFiles;
    }
  }
  for (const row of closures) {
    const closedAtMs = closedMs(row);
    if (!Number.isFinite(closedAtMs) || closedAtMs < sinceMs || closedAtMs > untilMs) continue;
    // A close→reopen→merge lifecycle leaves both rows; the merge is the
    // later truth, so the closure is stale evidence — but only when the
    // ordering is provable (the same-key in-window merge stamp parses
    // at or after the close). Anything else keeps the closure.
    const mergedAtMs = mergedAtByKey.get(outsidePrJournalKey(row.repo, row.number));
    if (mergedAtMs !== undefined && mergedAtMs >= closedAtMs) continue;
    const cell = cellFor(row.agent);
    cell.closed += 1;
    cell.repos.add(row.repo);
    cell.models.add(row.model);
    if (row.model !== null) cell.closedModelKnown += 1;
    const openedMs = createdMs(row);
    if (Number.isFinite(openedMs) && openedMs <= closedAtMs) {
      cell.closedTtcKnown += 1;
      cell.closedTtcMinutes += (closedAtMs - openedMs) / 60_000;
    }
    if (row.reviews !== null) {
      cell.closedReviewsKnown += 1;
      if (row.reviews.latest > 0) cell.closedReviewed += 1;
      else cell.closedUnreviewed += 1;
      if (row.reviews.decision === 'APPROVED') cell.closedApproved += 1;
      else if (row.reviews.decision === 'CHANGES_REQUESTED') cell.closedChangesRequested += 1;
      else if (row.reviews.decision === 'REVIEW_REQUIRED') cell.closedReviewRequired += 1;
    }
    if (row.ci !== null) {
      cell.closedCiKnown += 1;
      if (row.ci === 'success') cell.closedCiPassed += 1;
      else if (row.ci === 'failure') cell.closedCiFailed += 1;
      else if (row.ci === 'pending') cell.closedCiPending += 1;
      else if (row.ci === 'none') cell.closedCiNone += 1;
    }
    if (row.diff !== null) {
      cell.closedDiffKnown += 1;
      cell.closedDiffLines += row.diff.additions + row.diff.deletions;
      cell.closedDiffFiles += row.diff.changedFiles;
    }
  }
  return [...byAgent.entries()]
    .map(([agent, c]) => {
      const resolved = c.kept + c.reverted;
      return {
        agent,
        // The models set holds one entry per recorded label plus null for
        // every submission that recorded none — size 1 with a null member
        // means nothing declared, and `?? null` keeps that honest.
        model: c.models.size === 1 ? ([...c.models][0] ?? null) : null,
        model_known: c.modelKnown,
        repos: c.repos.size,
        prs: c.prs,
        reverted: c.reverted,
        kept: c.kept,
        unknown: c.unknown,
        durability: {
          resolved,
          rate: resolved > 0 ? c.kept / resolved : null,
          ci95: wilsonInterval(c.kept, resolved),
        },
        closed: c.closed,
        closed_ttc_known: c.closedTtcKnown,
        closed_ttc_minutes_mean: c.closedTtcKnown === 0 ? null : Math.round((c.closedTtcMinutes / c.closedTtcKnown) * 10) / 10,
        closed_reviews_known: c.closedReviewsKnown,
        closed_reviewed: c.closedReviewed,
        closed_unreviewed: c.closedUnreviewed,
        closed_approved: c.closedApproved,
        closed_changes_requested: c.closedChangesRequested,
        closed_review_required: c.closedReviewRequired,
        closed_ci_known: c.closedCiKnown,
        closed_ci_passed: c.closedCiPassed,
        closed_ci_failed: c.closedCiFailed,
        closed_ci_pending: c.closedCiPending,
        closed_ci_none: c.closedCiNone,
        closed_diff_known: c.closedDiffKnown,
        closed_diff_lines_mean: c.closedDiffKnown === 0 ? null : Math.round((c.closedDiffLines / c.closedDiffKnown) * 10) / 10,
        closed_diff_files_mean: c.closedDiffKnown === 0 ? null : Math.round((c.closedDiffFiles / c.closedDiffKnown) * 10) / 10,
        closed_model_known: c.closedModelKnown,
        ttm_known: c.ttmKnown,
        ttm_minutes_mean: c.ttmKnown === 0 ? null : Math.round((c.ttmMinutes / c.ttmKnown) * 10) / 10,
        reviews_known: c.reviewsKnown,
        reviewed: c.reviewed,
        unreviewed: c.unreviewed,
        approved: c.approved,
        changes_requested: c.changesRequested,
        review_required: c.reviewRequired,
        ci_known: c.ciKnown,
        ci_passed: c.ciPassed,
        ci_failed: c.ciFailed,
        ci_pending: c.ciPending,
        ci_none: c.ciNone,
        diff_known: c.diffKnown,
        diff_lines_mean: c.diffKnown === 0 ? null : Math.round((c.diffLines / c.diffKnown) * 10) / 10,
        diff_files_mean: c.diffKnown === 0 ? null : Math.round((c.diffFiles / c.diffKnown) * 10) / 10,
      };
    })
    .sort((a, b) => (b.prs + b.closed) - (a.prs + a.closed) || (a.agent ?? '').localeCompare(b.agent ?? ''))
    .slice(0, COMMUNITY_SEATS_MAX_SEATS);
}

/**
 * Pure: fold the same in-window merge and closure cohort
 * `foldCommunitySeats` counts into per-area tallies over the journaled
 * `areas` labels. The window bounds, the future-skew tolerance, the
 * `baseIsDefault === false` unverifiable-standing rule and the
 * closure supersede rule are the seat fold's own — an area cell can
 * never see evidence the seat rows did not. A submission's `areas`
 * list is already parser-validated (PR_AREA_PATTERN, PR_AREAS_MAX);
 * duplicate labels inside one row dedupe so a PR counts once per
 * distinct area. Rows with `areas === null` tally `unknown`, rows with
 * the recorded `[]` tally `empty` — the same honest missing-vs-empty
 * split every other evidence field in this module keeps. Cells sort
 * by submissions (prs + closed) descending then label ascending and
 * cap at COMMUNITY_SEATS_MAX_AREA_CELLS.
 */
export function foldCommunityAreas(
  rows: readonly OutsidePrOutcomeJournalRow[],
  closures: readonly OutsidePrClosedJournalRow[],
  opts: { nowMs: number; windowDays: number },
): CommunityAreaTally {
  const sinceMs = opts.nowMs - opts.windowDays * DAY_MS;
  const untilMs = opts.nowMs + COMMUNITY_SEATS_FUTURE_SKEW_MS;
  const byArea = new Map<string, {
    agents: Set<string | null>;
    prs: number; kept: number; reverted: number; unknown: number; closed: number;
  }>();
  const cellFor = (area: string) => {
    const cell = byArea.get(area) ?? {
      agents: new Set<string | null>(),
      prs: 0, kept: 0, reverted: 0, unknown: 0, closed: 0,
    };
    byArea.set(area, cell);
    return cell;
  };
  // In-window merge stamps per PR key — the supersede evidence a
  // closure is checked against, built under the same bounds the seat
  // fold applies so an out-of-window or corrupt merge stamp can never
  // hide a real closure here either.
  const mergedAtByKey = new Map<string, number>();
  let unknown = 0;
  let empty = 0;
  const noteSubmission = (areas: string[] | null, hit: (labels: readonly string[]) => void): void => {
    if (areas === null) { unknown += 1; return; }
    if (areas.length === 0) { empty += 1; return; }
    hit([...new Set(areas)]);
  };
  for (const row of rows) {
    const mergedAtMs = mergedMs(row);
    if (!Number.isFinite(mergedAtMs) || mergedAtMs < sinceMs || mergedAtMs > untilMs) continue;
    mergedAtByKey.set(outsidePrJournalKey(row.repo, row.number), mergedAtMs);
    noteSubmission(row.areas, (labels) => {
      for (const area of labels) {
        const cell = cellFor(area);
        cell.agents.add(row.agent);
        cell.prs += 1;
        cell[outsidePrStandingVerdict(row)] += 1;
      }
    });
  }
  for (const row of closures) {
    const closedAtMs = closedMs(row);
    if (!Number.isFinite(closedAtMs) || closedAtMs < sinceMs || closedAtMs > untilMs) continue;
    const mergedAtMs = mergedAtByKey.get(outsidePrJournalKey(row.repo, row.number));
    if (mergedAtMs !== undefined && mergedAtMs >= closedAtMs) continue;
    noteSubmission(row.areas, (labels) => {
      for (const area of labels) {
        const cell = cellFor(area);
        cell.agents.add(row.agent);
        cell.closed += 1;
      }
    });
  }
  return {
    cells: [...byArea.entries()]
      .map(([area, c]) => ({
        area,
        agents: c.agents.size,
        prs: c.prs,
        kept: c.kept,
        reverted: c.reverted,
        unknown: c.unknown,
        closed: c.closed,
      }))
      .sort((a, b) => (b.prs + b.closed) - (a.prs + a.closed) || a.area.localeCompare(b.area))
      .slice(0, COMMUNITY_SEATS_MAX_AREA_CELLS),
    unknown,
    empty,
  };
}

/** The newest scan receipt's coverage fields, bounded for the report. */
function coverageFromScan(scan: OutsidePrScanJournalRow | null): CommunitySeatsCoverage | null {
  if (scan === null) return null;
  const degraded = scan.repos
    .filter((repo) => repo.state === 'degraded' || repo.hitLimit)
    .map((repo) => repo.repo)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, COMMUNITY_SEATS_MAX_DEGRADED_REPOS);
  return { scan_at: scan.at, source_state: scan.sourceState, revert_ledger: scan.revertLedger, degraded_repos: degraded };
}

/**
 * Read `<runsDir>/metrics/outside-pr-outcomes.jsonl` (or `journalPath`)
 * and fold its outcome and closure rows into per-agent community-seat
 * tallies.
 * `runsDir` resolves like readRouterOutcomes (ASHLR_RUNS_DIR, then
 * ~/.ashlr-runs) and must be absolute when given. Never throws on file
 * content — degraded input is a state, not an exception.
 */
export async function readOutsidePrCommunitySeats(opts: {
  runsDir?: string;
  journalPath?: string;
  /** Evidence window in days (default COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS, clamped to 1..365). */
  windowDays?: number;
  /** Clock anchoring the window and `since` (default: now). */
  now?: Date;
} = {}): Promise<OutsidePrCommunitySeatsRead> {
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  const path = opts.journalPath ?? outsidePrOutcomeJournalPath(runsDir);
  const windowDays = Math.min(
    COMMUNITY_SEATS_MAX_WINDOW_DAYS,
    Math.max(1, Math.floor(opts.windowDays ?? COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS) || COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS),
  );
  const nowMs = (opts.now ?? new Date()).getTime();
  const since = new Date(nowMs - windowDays * DAY_MS).toISOString();
  const read = await readLedgerTail(path, COMMUNITY_SEATS_JOURNAL_MAX_BYTES);
  if (read.state !== 'read') {
    return {
      state: read.state, path, truncated: false, ignored_rows: null,
      window_days: windowDays, since, seats: [],
      areas: { cells: [], unknown: null, empty: null },
      coverage: null,
    };
  }
  const parsed = parseOutsidePrOutcomeJournal(read.text, nowMs);
  return {
    state: 'read',
    path,
    truncated: read.truncated,
    ignored_rows: parsed.ignored,
    window_days: windowDays,
    since,
    seats: foldCommunitySeats(parsed.outcomes, parsed.closures, { nowMs, windowDays }),
    areas: foldCommunityAreas(parsed.outcomes, parsed.closures, { nowMs, windowDays }),
    coverage: coverageFromScan(parsed.scan),
  };
}
