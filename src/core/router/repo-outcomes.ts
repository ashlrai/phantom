/**
 * repo-outcomes.ts — fold the recorded repo label on router outcomes into
 * per-repo verdict tallies.
 *
 * contrib/mac/dispatchd.py's metric() stamps `repo` on every jobs.jsonl
 * row it writes for a job — the ready line's repo cell copied onto
 * enqueue/claim/launch/skip/defer/outcome/task_outcome rows alike, a
 * bare fleet name (`phantom`, `lexicon`) or an `owner/repo` pair — and
 * the outcome fold carries the newest recognized value as `o.repo`
 * (src/core/router/outcomes.ts), with the reward-signal ledger's
 * recorded repo filling it when the jobs fold left it null. The repo is
 * the work market's allocation axis: work_market.py's repo_share
 * receipts decide how much dispatch attention each repository's ready
 * work earns, and docs/QUEUE.md's shared-queue market ranks jobs across
 * repos — so the repo a job targeted is the fleet's own statement of
 * which codebase its merge, CI, cost and wall evidence belongs to.
 *
 * `phm router outcomes` prints the repo per job and its `arms`/`models`/
 * `tiers` blocks roll up the recorded experiment labels, launch models
 * and queue tiers — but until now nothing aggregated the repo itself.
 * The outcome fold's own header names the intent ("the repo the job
 * targeted reaches router.outcome.v1 … so per-repo outcome mixes can be
 * read beside the per-lane and per-class ones"), yet the label only ever
 * reached the per-job rows and the weight fold's top-recorded-repo
 * evidence context — never a tally. Every existing per-repo consumer
 * reads a different evidence class: the fleet eval report's `repo`
 * groups tally post-merge durability (reverted/regressed/followed-up)
 * from the signed observation ledger and gh exports, and the work
 * market's repo_share rows record attention allocation, not outcomes.
 * None of them answers the calibration question the repo cell exists
 * for: which repositories' dispatched jobs actually produce held merges,
 * first-pass CI and diffs at what cost and wall — and which repos' work
 * keeps finishing empty or coming back reverted while the market keeps
 * feeding them attention?
 *
 * foldRepoOutcomes is that rollup: one tally per recorded repo over the
 * caller's outcome set — the retained jobs-ledger window `phm router
 * outcomes` reports. It is read-only analysis of evidence already
 * folded; it writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The repo is the recorded label only, verbatim. An outcome joins a
 *    cell when `repo` is non-null; outcomes whose repo stayed
 *    unrecorded contribute to no cell — the untallied remainder is the
 *    unlabeled cohort, never guessed onto a repo. A bare fleet name and
 *    an `owner/repo` pair stay distinct recorded labels: nothing in the
 *    outcome record proves they name the same repository, so they never
 *    merge into one cell.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null); `merge_rate`
 *    is held merges over resolved and stays null when no verdict was
 *    recorded — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count. `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero, matching the
 *    RouterWeightEvidence convention. `empty` counts finishes recorded
 *    as producing no diff (`empty === true` on the finish row's
 *    recorded verdict) — the repo-relevant waste signal merge_rate
 *    cannot see, since a job that finishes empty never reaches a merge
 *    verdict at all and still consumed the repo's market attention.
 *  - Deterministic order: cells sort by jobs descending, then repo, so
 *    a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most repo cells one fold returns. The fleet's repo vocabulary is a
 * handful of labels (the companion repos plus `owner/repo` pairs the
 * reward ledger records); the cap only bounds a pathological ledger,
 * never the honest vocabulary.
 */
export const REPO_OUTCOMES_MAX_CELLS = 64;

export interface RepoOutcomeTally {
  /** The recorded repo label — a bare fleet name or an `owner/repo` pair, verbatim as dispatchd/reward rows recorded it. */
  repo: string;
  /** Outcomes in the set carrying this recorded repo. */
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

interface RepoCell {
  repo: string;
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
 * Pure: tally the recorded repo label across an outcome set. Cells sort
 * by jobs descending then repo ascending; the result is capped at
 * REPO_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldRepoOutcomes(outcomes: readonly RouterOutcome[]): RepoOutcomeTally[] {
  const cells = new Map<string, RepoCell>();
  for (const o of outcomes) {
    if (o.repo === null) continue;
    const cell = cells.get(o.repo) ?? {
      repo: o.repo, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.repo, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.repo.localeCompare(b.repo))
    .slice(0, REPO_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      repo: c.repo,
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
