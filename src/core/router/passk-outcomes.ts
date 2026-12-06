/**
 * passk-outcomes.ts — fold the advisory pass^k score on router
 * outcomes into per-score-band tallies.
 *
 * `phm eval passk` publishes eval.lane-scores.v1 — each (lane, model)
 * pair's passPowK, the offline suite's estimate that all k recorded
 * trials pass — and readRouterOutcomes joins the standing projection
 * onto every outcome as `o.passk` through laneScoreLookup
 * (src/core/router/outcomes.ts): the pair's CURRENT score applied to
 * the whole retained window, null when the projection is missing,
 * degraded, ambiguous for the pair or carries no usable score. The
 * same score reaches routing advisory-only — lane-rank surfaces it
 * as `evalScore` per pool — and the weight fold already reports it
 * per group as `passk_known`/`passk_mean` evidence.
 *
 * Until now nothing checked the score against realized outcomes.
 * The per-job `passk=` label prints the raw score without context,
 * the models block answers "how did THIS (lane, model) pair
 * end" without reference to its eval score, and the weight fold's
 * per-group passk_mean is proposal-group evidence that never joins
 * realized per-band outcomes — so the calibration question went
 * unreported: do jobs dispatched onto pairs the eval scored high
 * actually merge, pass CI first time and finish cheap and fast at
 * the same rate jobs on pairs the eval scored low or zero, or is
 * the advisory score noise the router would be wrong to trust?
 *
 * foldPasskOutcomes is that rollup: one tally per recorded score
 * band over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The band is the recorded score only. An outcome joins a cell
 *    when its standing `passk` is a finite number inside the
 *    producer's own [0, 1] range — passPowK is (passes/trials)^k,
 *    so a value outside the interval is corrupt projection
 *    evidence, never guessed onto a band. Outcomes with `passk`
 *    null — missing or degraded projection, an unlisted or
 *    ambiguous pair, a pair whose row recorded no score — join no
 *    cell: the untallied remainder is the no-recorded-score
 *    cohort, never zero.
 *  - The score is a snapshot, not a history. laneScoreLookup
 *    resolves every outcome against the LATEST published
 *    lane-scores projection, so a cell reads "outcomes whose pair
 *    carries this standing score today" — a pair re-scored by a
 *    newer eval moves its whole job history to the new band at
 *    once. The block is a standing-score calibration, never a
 *    claim about what the score was when each job ran; reports
 *    wanting point-in-time scores need the projection's own
 *    history, which the outcome fold does not retain.
 *  - `score_0` splits the recorded floor from the open-low band:
 *    passPowK exactly 0 means the pair's eval trials recorded zero
 *    passes — categorically different evidence from a pair that
 *    passed some trials but never swept all k — and the
 *    eval-floor-vs-eval-weak comparison is the calibration's most
 *    decision-relevant contrast, so the two never share a cell.
 *  - `pairs` counts the distinct recorded (lane, model) pairs the
 *    cell's scores were looked up under — the band's breadth. A
 *    cell fed by a single pair is that pair's models-block row
 *    re-banded, not independent fleet evidence; the count keeps a
 *    one-pair band from reading like a fleet-wide verdict. The
 *    score joins only under a recorded lane and model
 *    (laneScoreLookup's own gate), so real cells always name their
 *    pairs; a synthetic outcome carrying passk with a null half
 *    still counts as its recorded (possibly null) pair.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - `passk_mean` divides by `jobs` — every cell member carries a
 *    recorded score by construction, so the denominator equals the
 *    cell's job count and the mean is the exact in-band average;
 *    it stays null only when the cell is empty (unreachable),
 *    matching the mean-with-coverage convention every sibling
 *    tally keeps. It shows where inside the band the recorded
 *    mass sits — a `score_0_25_0_50` cell averaging 0.49 reads
 *    differently from one averaging 0.26.
 *  - Every other mean carries its own recorded denominator,
 *    matching the RouterWeightEvidence convention:
 *    `ci_first_pass_rate` divides by `ci_first_pass_known`,
 *    `cost_usd_mean` by `cost_known`, `wall_s_mean` by
 *    `wall_known` and `empty_rate` by `empty_known` — each null
 *    when its denominator is zero.
 *  - Deterministic order: cells present ascending on the score
 *    ladder — the dose-response read the block exists for. The
 *    vocabulary is closed at five cells; the cap only bounds a
 *    pathological ledger or future band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most passk cells one fold returns. The band vocabulary is
 * closed — the recorded floor plus four score bands — so the cap
 * only guards a pathological ledger or a future vocabulary
 * growth, never the honest cells.
 */
export const PASSK_OUTCOMES_MAX_CELLS = 16;

/**
 * The recorded score band an outcome joins. Bands key on the
 * standing `passk` — the (lane, model) pair's passPowK from the
 * latest eval.lane-scores.v1 projection — on the fold's fixed
 * ladder over the producer's [0, 1] range: `score_0` the exact
 * recorded floor (zero trial passes), `score_0_0_25` the open-low
 * band above it, then quartiles `score_0_25_0_50`,
 * `score_0_50_0_75` and `score_0_75_1_00`. A null or
 * out-of-range score joins no cell.
 */
export type PasskBand =
  | 'score_0'
  | 'score_0_0_25'
  | 'score_0_25_0_50'
  | 'score_0_50_0_75'
  | 'score_0_75_1_00';

/** The band ladder in presentation order — ascending score. */
const BAND_ORDER: readonly PasskBand[] = [
  'score_0', 'score_0_0_25', 'score_0_25_0_50', 'score_0_50_0_75', 'score_0_75_1_00',
];

const bandRank = (band: PasskBand): number => BAND_ORDER.indexOf(band);

const bandOf = (score: number): PasskBand => {
  if (score === 0) return 'score_0';
  if (score < 0.25) return 'score_0_0_25';
  if (score < 0.5) return 'score_0_25_0_50';
  if (score < 0.75) return 'score_0_50_0_75';
  return 'score_0_75_1_00';
};

export interface PasskOutcomeTally {
  /** The recorded score band the standing passk landed in. */
  band: PasskBand;
  /** Outcomes in the set whose standing passk recorded this band. */
  jobs: number;
  /** Distinct recorded (lane, model) pairs the cell's scores were looked up under — the band's breadth. */
  pairs: number;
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
  /** Mean recorded passk over the cell's jobs — the exact in-band mean; equals jobs by construction, kept for shape parity. */
  passk_mean: number | null;
}

interface PasskCell {
  band: PasskBand;
  jobs: number;
  pairs: Set<string>;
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
  scoreSum: number;
}

const newCell = (band: PasskBand): PasskCell => ({
  band, jobs: 0, pairs: new Set(), resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0, scoreSum: 0,
});

/**
 * Pure: tally the recorded passk bands across an outcome set. An
 * outcome joins the cell its standing `passk` bands into, once —
 * the score is a single standing scalar. Cells present ascending
 * on the score ladder; the result is capped at
 * PASSK_OUTCOMES_MAX_CELLS. Every rate and mean carries its own
 * recorded denominator and stays null when that denominator is
 * zero — unknown never becomes zero.
 */
export function foldPasskOutcomes(outcomes: readonly RouterOutcome[]): PasskOutcomeTally[] {
  const cells = new Map<PasskBand, PasskCell>();
  for (const o of outcomes) {
    if (o.passk === null || !Number.isFinite(o.passk) || o.passk < 0 || o.passk > 1) continue;
    const band = bandOf(o.passk);
    const cell = cells.get(band) ?? newCell(band);
    cell.jobs += 1;
    cell.pairs.add(JSON.stringify([o.lane, o.model]));
    cell.scoreSum += o.passk;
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
    cells.set(band, cell);
  }
  return [...cells.values()]
    .sort((a, b) => bandRank(a.band) - bandRank(b.band))
    .slice(0, PASSK_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      band: c.band,
      jobs: c.jobs,
      pairs: c.pairs.size,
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
      passk_mean: c.jobs === 0 ? null : round6(c.scoreSum / c.jobs),
    }));
}
