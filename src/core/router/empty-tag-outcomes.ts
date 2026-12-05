/**
 * empty-tag-outcomes.ts — fold the fleet's recorded empty-job WHY tag
 * on router outcomes into per-tag tallies.
 *
 * The daemon's `empty-tag-sync` off-tick job and `phm jobs empty
 * --record` append `job.empty-tag.v1` rows to
 * metrics/empty-tags.jsonl — one per job whose newest in-window finish
 * recorded `empty` (and was not a precheck skip), classified from the
 * job's log tail by empty-final-reason.ts into the closed five-tag
 * vocabulary (src/core/fleet/empty-tags.ts): `already_done` (the work
 * was already on master or a duplicate), `pool_cap` (a model limit or
 * quota wall), `blocked` (a missing file, tool or permission),
 * `no_change_needed` (genuinely nothing to change) and `unknown` (the
 * classifier's own could-not-classify bucket). The outcome fold joins
 * the first eligible tag onto `o.empty_tag` regardless of the job's
 * standing finish verdict — it is the fleet's post-hoc diagnosis of an
 * empty episode the job experienced, distinct from `empty`/`empty_class`
 * (the finish row's own measured verdicts) and from `empty_tag_state`,
 * the ledger-health fields the report already prints.
 *
 * `phm router outcomes` prints the tag per job, the weight fold
 * tallies it only as `unknown_empty_tags` — a diagnostic inside the
 * unknown-outcome cohort that explains unresolved jobs rather than
 * scoring the classifier — and the empty-tag improvement backlog turns
 * recurring tags into queue items over a 72-hour window without ever
 * joining realized outcomes. Until now nothing answered the
 * calibration question the tag exists for: of the jobs the fleet
 * diagnosed with each empty cause, what did they go on to do — which
 * tags precede held merges and first-pass CI, which precede work that
 * never resolves or still stands empty, and does the `unknown` bucket
 * hide the same outcome profile as the named causes or a different
 * one entirely?
 *
 * foldEmptyTagOutcomes is that rollup: one tally per recorded
 * empty_tag over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports, joined with the retained
 * empty-tags tail. It is read-only analysis of evidence already
 * folded; it writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The tag is the recorded label only. An outcome joins a cell when
 *    `empty_tag` is non-null; outcomes the retained window recorded no
 *    tag for — never finished empty inside it, the tag evidence aged
 *    out of the tags tail, or the tags ledger was not read —
 *    contribute to no cell. The untallied remainder is the
 *    untagged cohort, never guessed onto a cause; a recorded `unknown`
 *    tag is itself a cell, distinct from missing evidence.
 *  - The tag describes an empty episode, not the job's final state.
 *    The sync writes a tag once per job and never removes it, so a job
 *    tagged `pool_cap` that later retried into a merge still carries
 *    the tag — `resolved`/`merge_rate` carry that realized outcome
 *    while `empty_known`/`empty`/`empty_rate` carry the standing
 *    finish verdict, so a cell's merge_rate is the diagnosed-episode
 *    cohort's yield and its empty_rate the share still standing empty.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A cell whose tags all resolved
 *    unresolved reads merge_rate 0 or null exactly as recorded —
 *    evidence worth seeing rather than hiding.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then tag,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most empty-tag cells one fold returns. The producer vocabulary is
 * five fixed tags; the cap only bounds a pathological ledger or a
 * future vocabulary growth, never the honest labels.
 */
export const EMPTY_TAG_OUTCOMES_MAX_CELLS = 16;

export interface EmptyTagOutcomeTally {
  /** The recorded empty-job WHY tag — empty-tags.ts's closed vocabulary, verbatim. */
  tag: string;
  /** Outcomes in the set carrying this recorded empty tag. */
  jobs: number;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those, outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean recorded cost_usd over cost_known; null when none recorded. */
  cost_usd_mean: number | null;
  /** Of those, outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known; null when none recorded. */
  wall_s_mean: number | null;
  /** Of those, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
}

interface TagCell {
  tag: string;
  jobs: number;
  resolved: number;
  held: number;
  reverted: number;
  ciKnown: number;
  ciPass: number;
  costKnown: number;
  costSum: number;
  wallKnown: number;
  wallSum: number;
  emptyKnown: number;
  empty: number;
}

/**
 * Pure: tally the recorded empty-job WHY tag across an outcome set.
 * Cells sort by jobs descending then tag ascending; the result is
 * capped at EMPTY_TAG_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldEmptyTagOutcomes(outcomes: readonly RouterOutcome[]): EmptyTagOutcomeTally[] {
  const cells = new Map<string, TagCell>();
  for (const o of outcomes) {
    if (o.empty_tag === null) continue;
    const cell = cells.get(o.empty_tag) ?? {
      tag: o.empty_tag, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    if (o.merged !== null) {
      cell.resolved += 1;
      if (o.merged) {
        if (o.reverted === true) cell.reverted += 1;
        else cell.held += 1;
      }
    }
    if (o.ci_first_pass !== null) { cell.ciKnown += 1; if (o.ci_first_pass) cell.ciPass += 1; }
    if (o.cost_usd !== null) { cell.costKnown += 1; cell.costSum += o.cost_usd; }
    if (o.wall_s !== null) { cell.wallKnown += 1; cell.wallSum += o.wall_s; }
    if (o.empty !== null) { cell.emptyKnown += 1; if (o.empty) cell.empty += 1; }
    cells.set(o.empty_tag, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.tag.localeCompare(b.tag))
    .slice(0, EMPTY_TAG_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      tag: c.tag,
      jobs: c.jobs,
      resolved: c.resolved,
      held: c.held,
      reverted: c.reverted,
      merge_rate: c.resolved === 0 ? null : round6(c.held / c.resolved),
      ci_first_pass_known: c.ciKnown,
      ci_first_pass_rate: c.ciKnown === 0 ? null : round6(c.ciPass / c.ciKnown),
      cost_known: c.costKnown,
      cost_usd_mean: c.costKnown === 0 ? null : round6(c.costSum / c.costKnown),
      wall_known: c.wallKnown,
      wall_s_mean: c.wallKnown === 0 ? null : round6(c.wallSum / c.wallKnown),
      empty_known: c.emptyKnown,
      empty: c.empty,
      empty_rate: c.emptyKnown === 0 ? null : round6(c.empty / c.emptyKnown),
    }));
}
