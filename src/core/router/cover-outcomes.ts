/**
 * cover-outcomes.ts — fold the fleet's recorded covering-job links on
 * router outcomes into per-(kind, reason) tallies of what the cited
 * covers actually resolved to.
 *
 * Two standing verdicts carry a recorded cover — the job id of the
 * attempt the fleet says already covers the work:
 *
 *  - The keep-queued hold: dispatchd's launch loop writes
 *    `dispatch_deferred` when a ready line's request digest is
 *    already claimed (`duplicate-request`, `repeatOf` naming the
 *    earlier claim's owner) or the job's own attempt is in flight
 *    (`active-attempt`, `repeatOf` naming the job itself), and
 *    `recut_admission` rows whose `action` is `defer`
 *    (`recut-in-flight`, `repeatOf` naming the loop identity's
 *    in-flight prior attempt; contrib/mac/dispatchd.py,
 *    contrib/mac/launch_precheck.py). The outcome fold keeps the
 *    standing verdict as `o.deferred`/`defer_reason`/
 *    `defer_repeat_of` — `null` whenever `deferred` is not `true`,
 *    and `precheck_parked` rows park the job itself and record no
 *    cover.
 *  - The terminal no-op: an empty-family outcome-phase row
 *    (`DONE-NOOP` and kin) whose `repeatOf` names the recut
 *    verdict's in-flight or merged prior attempt — the
 *    `recut_admission` skip's `recut-already-merged` cover carried
 *    through. The outcome fold keeps it as `o.noop`/`noop_reason`/
 *    `noop_repeat_of` — `null` whenever `noop` is not `true`, and
 *    the dispatchd admission, repair-freshness and restock
 *    retirements record no cover.
 *
 * Until now nothing joined either link against the cover's realized
 * outcome. `phm router outcomes` prints the triple per job, the
 * `defers` block counts `defer_repeat_of` non-null as a coverage
 * figure (`covered`) and the pending no-op fold counts
 * `noop_repeat_of` the same way — both count that a cover was
 * recorded, never what the cover did. foldRecoveryOutcomes joins
 * the recovery spawn link's parent side, but the defer/no-op
 * covers are different links nothing reads. The dedupe-precision
 * question the receipts exist for went unreported: of the
 * covering attempts the fleet's holds and no-op retirements cite,
 * per recorded reason, how many recorded a held merge — work that
 * landed through the cover, validating the hold or the no-op — how
 * many closed unmerged or came back reverted — work the verdict
 * retired whose cover died — and how many never resolved inside
 * the retained window, unknown staying unknown.
 *
 * foldCoverOutcomes is that rollup: one tally per (kind, reason)
 * pair over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis
 * of evidence already folded; it writes nothing, reads no ledger
 * and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded cover link only: an outcome joins
 *    a `defer` cell when `deferred === true` and
 *    `defer_repeat_of` is non-null, a `noop` cell when `noop ===
 *    true` and `noop_repeat_of` is non-null. The reason key is the
 *    weight fold's own vocabulary — `defer_reason`/`noop_reason`
 *    when the standing verdict recorded a bounded label, else
 *    `unlabeled` — and `kind` keeps the two vocabularies disjoint
 *    even if a label string ever collides. Verdicts with no
 *    recorded cover (precheck parks, admission and restock
 *    retirements) join no cell: the untallied remainder is the
 *    no-cover cohort, never guessed onto a reason.
 *  - A link naming the outcome's own `job_id` — the
 *    `active-attempt` defer, whose cover is the job's own
 *    in-flight attempt — counts in `self_links` and joins no cover
 *    verdict: the "cover" is the job itself, so its merge verdict
 *    is the job's own outcome the per-job line and the own-side
 *    folds already report. Counting it as a cover would re-report
 *    the cohort inside its own denominator.
 *  - The cover side dedupes like the recovery fold's parent side:
 *    `covers` counts the cell's distinct non-self cover job ids,
 *    and each distinct cover classifies once by its standing
 *    merge verdict inside the same retained window — `cover_known`
 *    when it resolved to an outcome, `cover_absent` when its rows
 *    aged out or the ledger never resolved it (unknown stays
 *    unknown, never zero-filled). Many jobs citing one cover —
 *    several duplicate-request holds on the same owner — count
 *    that cover once; citation multiplicity stays visible in
 *    `links`/`self_links`.
 *  - The cover's verdict classifies under the weight fold's own
 *    held rule: `merged === true` with `reverted !== true` is
 *    `cover_held` — the cover delivered and the hold or no-op
 *    cited work that landed; `merged === true` with `reverted ===
 *    true` is `cover_reverted` — the cover landed then came back,
 *    counted in resolved, never held; `merged === false` is
 *    `cover_closed` — the cover resolved without a merge, so the
 *    verdict retired work whose cover died; `merged === null` is
 *    `cover_open` — the cover's verdict is still unrecorded inside
 *    the window. `cover_resolved` is the merged-non-null covers —
 *    closed + held + reverted — and `cover_merge_rate` is
 *    cover_held over cover_resolved, null when no cover recorded
 *    a verdict. These are realized-outcome tallies, never causal
 *    claims that the verdict produced the cover's merge.
 *  - Deterministic order: cells sort by links descending, then
 *    kind, then reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most (kind, reason) cells one fold returns. The recorded
 * vocabulary is the two producers' closed reason sets plus
 * `unlabeled`; the cap only bounds a pathological ledger or
 * future vocabulary growth, never the honest labels.
 */
export const COVER_OUTCOMES_MAX_CELLS = 32;

/** The cover-link kind a cell tallies: the keep-queued hold's `defer_repeat_of` or the terminal no-op's `noop_repeat_of`. */
export type CoverKind = 'defer' | 'noop';

export interface CoverOutcomeTally {
  /** Which recorded cover link the cell tallies — `defer` for `defer_repeat_of` on a standing keep-queued hold, `noop` for `noop_repeat_of` on a standing terminal no-op. */
  kind: CoverKind;
  /** The standing verdict's recorded reason — `defer_reason`/`noop_reason` verbatim, or `unlabeled` when the verdict recorded no reason. */
  reason: string;
  /** Outcomes in the set carrying this (kind, reason) cover link — citations, including self-links. */
  links: number;
  /** Of those, links naming the outcome's own `job_id` (`active-attempt` defers) — excluded from every cover figure. */
  self_links: number;
  /** The cell's distinct non-self cover job ids cited — the join cohort the cover_* figures classify. */
  covers: number;
  /** Of those, covers that resolved to an outcome inside the same retained window. */
  cover_known: number;
  /** Of those, covers whose rows aged out of the window or never resolved — unknown stays unknown. */
  cover_absent: number;
  /** Of the known covers, standing merge verdict still unrecorded (`merged === null`). */
  cover_open: number;
  /** Of the known covers, resolved without a merge (`merged === false`). */
  cover_closed: number;
  /** Of the known covers, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  cover_held: number;
  /** Of the known covers, merges recorded as reverted — counted in cover_resolved, never in cover_held. */
  cover_reverted: number;
  /** cover_closed + cover_held + cover_reverted — known covers with a recorded merge verdict. */
  cover_resolved: number;
  /** cover_held / cover_resolved; null when no known cover recorded a merge verdict. */
  cover_merge_rate: number | null;
}

interface CoverCell {
  kind: CoverKind;
  reason: string;
  links: number;
  selfLinks: number;
  covers: Set<string>;
}

/**
 * Pure: tally the recorded covering-job links across an outcome
 * set, joining each distinct cited cover to its standing merge
 * verdict inside the same window. Cells sort by links descending,
 * then kind, then reason; the result is capped at
 * COVER_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldCoverOutcomes(outcomes: readonly RouterOutcome[]): CoverOutcomeTally[] {
  const byId = new Map<string, RouterOutcome>();
  for (const o of outcomes) byId.set(o.job_id, o);
  const cells = new Map<string, CoverCell>();
  const link = (kind: CoverKind, verdict: boolean | null, reason: string | null, cover: string | null, self: string): void => {
    if (verdict !== true || cover === null) return;
    const key = `${kind}\n${reason ?? 'unlabeled'}`;
    const cell = cells.get(key) ?? { kind, reason: reason ?? 'unlabeled', links: 0, selfLinks: 0, covers: new Set<string>() };
    cell.links += 1;
    if (cover === self) cell.selfLinks += 1;
    else cell.covers.add(cover);
    cells.set(key, cell);
  };
  for (const o of outcomes) {
    link('defer', o.deferred, o.defer_reason, o.defer_repeat_of, o.job_id);
    link('noop', o.noop, o.noop_reason, o.noop_repeat_of, o.job_id);
  }
  return [...cells.values()]
    .sort((a, b) => b.links - a.links || a.kind.localeCompare(b.kind) || a.reason.localeCompare(b.reason))
    .slice(0, COVER_OUTCOMES_MAX_CELLS)
    .map((c) => {
      let coverKnown = 0;
      let coverOpen = 0;
      let coverClosed = 0;
      let coverHeld = 0;
      let coverReverted = 0;
      for (const coverId of c.covers) {
        const cover = byId.get(coverId);
        if (cover === undefined) continue;
        coverKnown += 1;
        if (cover.merged === null) coverOpen += 1;
        else if (!cover.merged) coverClosed += 1;
        else if (cover.reverted === true) coverReverted += 1;
        else coverHeld += 1;
      }
      const coverAbsent = c.covers.size - coverKnown;
      const coverResolved = coverClosed + coverHeld + coverReverted;
      return {
        kind: c.kind,
        reason: c.reason,
        links: c.links,
        self_links: c.selfLinks,
        covers: c.covers.size,
        cover_known: coverKnown,
        cover_absent: coverAbsent,
        cover_open: coverOpen,
        cover_closed: coverClosed,
        cover_held: coverHeld,
        cover_reverted: coverReverted,
        cover_resolved: coverResolved,
        cover_merge_rate: coverResolved === 0 ? null : round6(coverHeld / coverResolved),
      };
    });
}
