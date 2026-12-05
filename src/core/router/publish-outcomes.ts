/**
 * publish-outcomes.ts — fold the recorded publish-station verdict on
 * router outcomes into per-class tallies.
 *
 * contrib/mac/reap-one.sh's RESULT-line fold appends one
 * `{"event":"publish","job","lane","url","class",...}` receipt per
 * finished job — `pr` a pull request opened, `archived`/`empty`/
 * `denied`/`unknown` the recorded non-PR verdicts, `abort_<word>` the
 * publish gate's recorded refusal (`abort_secret_shape` the
 * secret-shape gate among them) — and the outcome fold carries the
 * newest recognized class as `o.publish_class` plus the reaper's
 * `inferred` marker as `o.publish_inferred`
 * (src/core/router/outcomes.ts). The publish station is where finished
 * work either becomes a PR or dies: a job can complete with a diff,
 * pass every launch-side check, and still end denied, archived or
 * secret-shape-aborted at publish — work the merge verdict alone
 * reads as merely unresolved.
 *
 * `phm router outcomes` prints the class per job and its
 * arms/models/tiers/repos/classes blocks roll up the recorded
 * experiment, model, tier, repo and work-class labels — but until now
 * nothing aggregated the publish verdict itself. Every existing
 * consumer sees publish only as the finish→publish wait boundary or
 * the PR URL claim: the weight fold's publish_wait_s_mean times the
 * station, job-latency's publish_wait phase measures the same span,
 * and the merge/CI/cost tallies count only jobs that got past it —
 * none of them answers the yield question the class exists for: of
 * the work each publish verdict recorded, how much became a held
 * merge, how much died at the gate, and which verdicts recur?
 *
 * foldPublishOutcomes is that rollup: one tally per recorded
 * publish_class over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only. An outcome joins a cell
 *    when `publish_class` is non-null; outcomes whose publish verdict
 *    stayed unrecorded — never reached the station inside the
 *    retained window, or only rows without a recognized class —
 *    contribute to no cell. The untallied remainder is the
 *    unpublished cohort, never guessed onto a class.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A `pr`-class cell's merge_rate is the
 *    publish-to-merge yield; an `abort_*`/`denied`/`empty` cell's
 *    resolved count is the recorded leak — merges there mean the
 *    verdict was superseded by a later publish or the PR landed
 *    anyway, evidence worth seeing rather than hiding.
 *  - `inferred` counts the standing publish verdicts the reaper
 *    inferred rather than measured (`publish_inferred === true`) —
 *    today only `empty`-class rows carry it, so the count qualifies
 *    that cell's empty_rate evidence: inferred empties are the
 *    weaker 12.1-heuristic receipts, not measured no-diff finishes.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then class,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most publish-class cells one fold returns. The producer vocabulary
 * is a handful of fixed classes plus `abort_<word>` variants; the cap
 * only bounds a pathological ledger, never the honest vocabulary.
 */
export const PUBLISH_OUTCOMES_MAX_CELLS = 32;

export interface PublishOutcomeTally {
  /** The recorded publish-station verdict class — reap-one.sh's `class` field, verbatim. */
  publish_class: string;
  /** Outcomes in the set carrying this recorded publish verdict. */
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
  /** Of those, standing publish verdicts the reaper inferred rather than measured (`publish_inferred === true`). */
  inferred: number;
}

interface PublishCell {
  publish_class: string;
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
  inferred: number;
}

/**
 * Pure: tally the recorded publish-station verdict across an outcome
 * set. Cells sort by jobs descending then publish_class ascending; the
 * result is capped at PUBLISH_OUTCOMES_MAX_CELLS with the largest
 * cells kept.
 */
export function foldPublishOutcomes(outcomes: readonly RouterOutcome[]): PublishOutcomeTally[] {
  const cells = new Map<string, PublishCell>();
  for (const o of outcomes) {
    if (o.publish_class === null) continue;
    const cell = cells.get(o.publish_class) ?? {
      publish_class: o.publish_class, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0, inferred: 0,
    };
    cell.jobs += 1;
    if (o.publish_inferred === true) cell.inferred += 1;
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
    cells.set(o.publish_class, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.publish_class.localeCompare(b.publish_class))
    .slice(0, PUBLISH_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      publish_class: c.publish_class,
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
      inferred: c.inferred,
    }));
}
