/**
 * provider-wall-outcomes.ts — fold the fleet's recorded provider-wall
 * lane holds on router outcomes into per-wall tallies.
 *
 * dispatchd's usage/quota and auth backoff scanners append one
 * `autobackoff_hold` receipt through metric() when a finished run's
 * log tail matched a provider error pattern AND the lane was held —
 * the confirmed provider-wall verdict, covering the auth walls the
 * session-handoff advisory never sees and the usage walls whose hold
 * landed where no advisory did (contrib/mac/dispatchd.py, mirrored in
 * src/core/router/outcomes.ts). The outcome fold keeps the newest
 * recognized hold as `o.provider_wall_trigger`/
 * `provider_wall_pattern`/`provider_wall_lane`: the trigger derives
 * from the producer's mirrored pattern tables — `usage-limit` for
 * the usage/quota scanner's family, `auth-failure` for the auth
 * scanner's, with a recorded `auth_failures` count marking the auth
 * streak holds outright — the pattern is the receipt's bounded
 * pattern id, and the lane the held lane in the bounded lane-id
 * shape. The receipt is attempt evidence, not a launch or terminal
 * verdict: it competes with nothing, the newest recognized hold row
 * replaces the triple wholesale, and the
 * `autobackoff_skip`/`authbackoff_skip` helper-unavailable receipts —
 * scans that recorded no verdict — never join.
 *
 * Until now nothing aggregated holds against realized outcomes. The
 * weight fold tallies triggers only as per-group diagnostics and
 * inside its unknown-outcome cohort (`provider_wall_triggers`,
 * `unknown_provider_walls`/`unknown_provider_wall_triggers`), the
 * backoff backlogs turn recurring holds into queue items without
 * joining outcomes, and the per-job `provider_wall_*=` labels answer
 * nothing in aggregate — so the calibration question went
 * unreported: which recorded provider walls precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty, and do auth walls (credential/ops problems) and
 * usage walls (quota exhaustion) carry different outcome profiles?
 *
 * foldProviderWallOutcomes is that rollup: one tally per recorded
 * (trigger, pattern) pair over the caller's outcome set — the
 * retained jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes nothing,
 * reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The wall is the recorded receipt only. An outcome joins a cell
 *    when `provider_wall_pattern` is non-null — the fold writes the
 *    triple only on a recognized `autobackoff_hold` row, so the
 *    pattern is the recorded-hold marker; `provider_wall_trigger`
 *    and `provider_wall_lane` join independently and may stay null.
 *    Outcomes whose retained window recorded no hold — every launch
 *    clean, the hold evidence aged out of the tail, or only
 *    helper-unavailable skip receipts — contribute to no cell. The
 *    untallied remainder is the no-recorded-wall cohort, never
 *    guessed onto a wall.
 *  - Cells key on the recorded (trigger, pattern) pair, not the
 *    trigger alone: the same pattern id can record under either
 *    family — `claude_oauth_expired` sits in the producer's usage
 *    table yet a row carrying `auth_failures` derives
 *    `auth-failure` — so trigger and pattern stay separate recorded
 *    fields and a dual-family pattern honestly occupies two cells.
 *    A hold whose pattern sat outside both mirrored tables still
 *    records its bounded id with trigger null; that cell's `trigger`
 *    reads null — the family is unknown, never guessed — while its
 *    `pattern` still names the recorded signature.
 *  - `lane_known` counts the cell's holds whose recorded
 *    `provider_wall_lane` joined in the bounded lane-id shape — a
 *    coverage count, never a rate. The held lane is usually the
 *    job's own lane; consumers join `o.lane` for the ran-on lane.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A hold describes the job's newest
 *    recognized receipt — a job that recovered and merged still
 *    tallies, so merge_rate is the walled cohort's yield, evidence
 *    worth seeing rather than hiding.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    trigger (unresolved families sort last on ties), then pattern,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most provider-wall cells one fold returns. The producer's pattern
 * vocabulary is a bounded identifier table of roughly fifteen known
 * ids that may each record under one or two trigger families; the
 * cap only bounds a pathological ledger or future vocabulary growth,
 * never the honest signatures.
 */
export const PROVIDER_WALL_OUTCOMES_MAX_CELLS = 24;

export interface ProviderWallOutcomeTally {
  /**
   * The recorded wall family — the autobackoff_hold receipt's derived
   * trigger verbatim (`usage-limit` for the usage/quota scanner's
   * pattern family, `auth-failure` for the auth scanner's). Null when
   * the recorded pattern resolved no family — a bounded pattern id
   * outside both mirrored tables — the family is unknown, never
   * guessed.
   */
  trigger: string | null;
  /** The recorded wall signature — the receipt's `pattern` id, verbatim in the bounded label shape. */
  pattern: string;
  /** Outcomes in the set whose standing provider-wall hold carries this recorded (trigger, pattern) pair. */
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
  /** Of those, holds whose recorded held lane joined in the bounded lane-id shape — a coverage count, never a rate. */
  lane_known: number;
}

interface WallCell {
  trigger: string | null;
  pattern: string;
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
  laneKnown: number;
}

/**
 * Pure: tally the recorded provider-wall (trigger, pattern) pairs
 * across an outcome set. Cells sort by jobs descending, then trigger
 * (unresolved families sort last on ties), then pattern; the result
 * is capped at PROVIDER_WALL_OUTCOMES_MAX_CELLS with the largest
 * cells kept.
 */
export function foldProviderWallOutcomes(outcomes: readonly RouterOutcome[]): ProviderWallOutcomeTally[] {
  const cells = new Map<string, WallCell>();
  for (const o of outcomes) {
    if (o.provider_wall_pattern === null) continue;
    // '|' cannot appear in either recorded field: pattern joins
    // only in [a-z0-9_.-] and trigger is the closed two-value
    // vocabulary or null.
    const key = `${o.provider_wall_trigger ?? ''}|${o.provider_wall_pattern}`;
    const cell = cells.get(key) ?? {
      trigger: o.provider_wall_trigger, pattern: o.provider_wall_pattern,
      jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0, laneKnown: 0,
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
    if (o.provider_wall_lane !== null) cell.laneKnown += 1;
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) => {
      if (b.jobs !== a.jobs) return b.jobs - a.jobs;
      // Unresolved families (trigger null) sort last on jobs ties.
      if (a.trigger !== b.trigger) {
        if (a.trigger === null) return 1;
        if (b.trigger === null) return -1;
        const cmp = a.trigger.localeCompare(b.trigger);
        if (cmp !== 0) return cmp;
      }
      return a.pattern.localeCompare(b.pattern);
    })
    .slice(0, PROVIDER_WALL_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      trigger: c.trigger,
      pattern: c.pattern,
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
      lane_known: c.laneKnown,
    }));
}
