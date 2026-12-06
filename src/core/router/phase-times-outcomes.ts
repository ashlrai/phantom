/**
 * phase-times-outcomes.ts — fold the recorded lifecycle phase
 * durations on router outcomes into per-(phase, band) tallies.
 *
 * The outcome fold keeps three recorded boundary-pair durations
 * beside the run wall time (src/core/router/outcomes.ts):
 * `queue_wait_s` — the jobs-ledger arrival stamp
 * (`enqueue`/`enqueued`/`queued`) to the job's first dispatch
 * (`claim`/`batch_claim`/`launch`), earliest dispatch minus latest
 * arrival at or before it; `publish_wait_s` — the finish → publish
 * boundary pair, how long finished work sat waiting for the publish
 * station; and `ci_wall_s` — the `ci_start`/`ci_complete` event pair,
 * the PR's recorded check wall seconds (the same evidence the
 * reward feed's ciWallMs and job-latency's phase readers consume,
 * fill-only from reward-signals when the retained tail dropped the
 * pair). Each stays null when its boundary evidence was missing or
 * ambiguous — a recorded floor, never a zero and never another
 * phase's duration.
 *
 * `phm router outcomes` prints all three per job and the wall_times
 * block bands the run wall, but nothing aggregated the waits
 * themselves against realized outcomes. The dose questions went
 * unreported: do jobs whose recorded queue wait ran hours merge and
 * pass CI first time at the same rate jobs admitted in seconds, do
 * the sub-minute and multi-hour bands hide different yields, and
 * where does the fleet's own wait evidence sit — a starved lane's
 * queue backlog, a publish station falling behind, CI suites
 * outgrowing their budgets? The weight fold reads these fields only
 * inside per-group means it does not even carry, job-latency's
 * phase projection answers per-job latency, and the merge-latency
 * readers consume ttm_s — so the phase dose-response had no verdict.
 *
 * foldPhaseTimesOutcomes is that rollup: one tally per recorded
 * (phase, duration band) pair over the caller's outcome set — the
 * retained jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes nothing,
 * reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The phase and band are the recorded labels only. An outcome
 *    joins a cell for each of its three phase fields that is
 *    non-null — up to three cells per outcome, once per recorded
 *    phase — banded by the fold's fixed ladder (`secs_0_59`
 *    through `secs_14400_plus`). Outcomes whose phase figure stayed
 *    null for a given phase join no cell for that phase: the
 *    untallied remainder per phase is the no-recorded-duration
 *    cohort, never guessed onto a band.
 *  - Each duration describes the job's standing figure — the
 *    newest-explicit value the outcome fold kept, like the other
 *    finish fields.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known`, `wait_s_mean` by `wait_known`
 *    and `empty_rate` by `empty_known` — each null when its
 *    denominator is zero. Every cell member carries a recorded
 *    duration for the cell's phase by construction, so `wait_known`
 *    equals `jobs` inside a cell; `wait_s_mean` stays — the exact
 *    in-band mean of that phase's seconds shows where the band's
 *    mass sits between its edges.
 *  - Deterministic order: cells present phase by phase in lifecycle
 *    order — `queue_wait` (arrival → first dispatch, pre-run),
 *    `publish_wait` (finish → publish, post-run pre-ship) then
 *    `ci_wall` (ci_start → ci_complete, the PR's checks after
 *    publish) — and ascending on the duration ladder inside each
 *    phase, the dose-response read the block exists for, so a
 *    refresh re-derives the same list. The vocabulary is closed at
 *    eighteen cells (three phases × six bands); the cap only bounds
 *    a pathological ledger or future band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most phase-time cells one fold returns. The vocabulary is closed —
 * three phases on a six-band ladder — so the cap only guards a
 * pathological ledger or a future vocabulary growth, never the
 * honest cells.
 */
export const PHASE_TIME_OUTCOMES_MAX_CELLS = 24;

/**
 * The recorded lifecycle phase a duration belongs to, in lifecycle
 * order. `queue_wait` is the jobs-ledger arrival → first-dispatch
 * wait (`queue_wait_s`); `publish_wait` is the finish → publish
 * station wait (`publish_wait_s`); `ci_wall` is the `ci_start` →
 * `ci_complete` check wall (`ci_wall_s`) — post-publish evidence, so
 * it sorts last.
 */
export type PhaseTimePhase = 'queue_wait' | 'publish_wait' | 'ci_wall';

/**
 * The recorded duration band a phase figure lands in. Bands key on
 * the standing phase seconds on the fold's fixed ladder, shared
 * across phases — the bucket is a duration, its meaning rides the
 * phase column. The first four bands mirror wall_times' ladder so
 * the common ranges read identically across blocks; the top two
 * extend past the dispatcher's two-hour run cap because waits
 * legitimately outlast runs — queue starvation on a held or
 * daily-cadence lane and a publish station falling behind run to
 * many hours, and collapsing them into one over-cap bucket would
 * hide exactly the starvation gradient the block exists to show.
 * `secs_0_59` collects the sub-minute figures — same-tick boundary
 * pairs, instant handoffs and the fastest checks.
 */
export type PhaseTimeBand =
  | 'secs_0_59'
  | 'secs_60_299'
  | 'secs_300_899'
  | 'secs_900_3599'
  | 'secs_3600_14399'
  | 'secs_14400_plus';

/** The measured-band ladder in presentation order — ascending duration. */
const BAND_ORDER: readonly PhaseTimeBand[] = [
  'secs_0_59', 'secs_60_299', 'secs_300_899', 'secs_900_3599', 'secs_3600_14399', 'secs_14400_plus',
];

const bandRank = (band: PhaseTimeBand): number => BAND_ORDER.indexOf(band);

const bandOf = (secs: number): PhaseTimeBand => {
  if (secs < 60) return 'secs_0_59';
  if (secs < 300) return 'secs_60_299';
  if (secs < 900) return 'secs_300_899';
  if (secs < 3600) return 'secs_900_3599';
  if (secs < 14400) return 'secs_3600_14399';
  return 'secs_14400_plus';
};

/** The phase specs in lifecycle order — the cell presentation order. */
const PHASES: readonly {
  phase: PhaseTimePhase;
  rank: number;
  seconds: (o: RouterOutcome) => number | null;
}[] = [
  { phase: 'queue_wait', rank: 0, seconds: (o) => o.queue_wait_s },
  { phase: 'publish_wait', rank: 1, seconds: (o) => o.publish_wait_s },
  { phase: 'ci_wall', rank: 2, seconds: (o) => o.ci_wall_s },
];

export interface PhaseTimeOutcomeTally {
  /** The recorded lifecycle phase the duration belongs to. */
  phase: PhaseTimePhase;
  /** The recorded duration band the standing phase figure landed in. */
  band: PhaseTimeBand;
  /**
   * Outcome-phase memberships in the set whose standing figure for
   * this phase recorded this band — an outcome joins once per
   * recorded phase, so the same job can appear in up to three
   * cells.
   */
  jobs: number;
  /** Of those memberships, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those memberships, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those memberships, outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean recorded cost_usd over cost_known; null when none recorded. */
  cost_usd_mean: number | null;
  /** Of those memberships, outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known; null when none recorded. */
  wall_s_mean: number | null;
  /** Of those memberships, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
  /** Of those memberships, outcomes with a recorded figure for this phase — equals jobs inside a cell by construction. */
  wait_known: number;
  /** Mean recorded phase seconds over wait_known — the exact in-band mean; null when none recorded (unreachable inside a cell, kept for shape parity). */
  wait_s_mean: number | null;
}

interface PhaseTimeCell {
  phase: PhaseTimePhase;
  phaseRank: number;
  band: PhaseTimeBand;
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
  waitKnown: number;
  waitSum: number;
}

const newCell = (phase: PhaseTimePhase, phaseRank: number, band: PhaseTimeBand): PhaseTimeCell => ({
  phase, phaseRank, band,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  waitKnown: 0, waitSum: 0,
});

/**
 * Pure: tally the recorded phase durations across an outcome set. An
 * outcome joins the cell its standing figure for each phase bands
 * into — once per phase whose figure is non-null, so one outcome can
 * feed up to three cells. Cells present phase by phase in lifecycle
 * order, ascending on the duration ladder inside each; the result is
 * capped at PHASE_TIME_OUTCOMES_MAX_CELLS. Every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldPhaseTimesOutcomes(outcomes: readonly RouterOutcome[]): PhaseTimeOutcomeTally[] {
  const cells = new Map<string, PhaseTimeCell>();
  for (const o of outcomes) {
    for (const spec of PHASES) {
      const secs = spec.seconds(o);
      if (secs === null) continue;
      const band = bandOf(secs);
      const key = `${spec.phase}:${band}`;
      const cell = cells.get(key) ?? newCell(spec.phase, spec.rank, band);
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
      cell.waitKnown += 1;
      cell.waitSum += secs;
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => a.phaseRank - b.phaseRank || bandRank(a.band) - bandRank(b.band))
    .slice(0, PHASE_TIME_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      phase: c.phase,
      band: c.band,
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
      wait_known: c.waitKnown,
      wait_s_mean: c.waitKnown === 0 ? null : round6(c.waitSum / c.waitKnown),
    }));
}
