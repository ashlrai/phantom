/**
 * usage-gap-outcomes.ts — fold the fleet's recorded usage-capture
 * gaps on router outcomes into per-reason tallies.
 *
 * dispatchd's `job_usage()` writes the usage block every finish row
 * carries (contrib/mac/dispatchd.py, mirrored in
 * src/core/router/outcomes.ts): `usage_source` names the measurement
 * path that supplied it — `devin-sessions-db` (the Devin CLI's own
 * sessions.db token metrics and billed ACUs), `claude-result-json`
 * (the claude result JSON usage block) or `tokens-line` (the 'tokens
 * used' log-line fallback) — and `usage_missing` names why usage
 * stayed unknowable when no path produced a token total:
 * `devin-session-db-missing`, `devin-session-db-unreadable`,
 * `devin-no-session-for-worktree`, `devin-usage-incomplete`,
 * `devin-usage-not-reported`, `claude-usage-incomplete`,
 * `claude-result-not-in-log`, `tokens-line-not-in-log` — the
 * producer's closed vocabulary today, recorded by the fold in the
 * same bounded identifier-label shape `failure_class` keeps, so a
 * producer's own bounded drift joins as its own visible cell rather
 * than being dropped. The outcome fold keeps the newest recorded
 * label as `o.usage_missing`: a finish that later captured usage
 * writes an explicit null the fold never lets erase a standing
 * label, so the field is the job's newest recorded capture gap in
 * the retained window — a job whose retry recovered its usage
 * capture still carries its last gap label.
 *
 * Until now nothing joined the capture-gap label against the job's
 * realized outcome. `phm router outcomes` carries the field per job
 * (JSON only — the text line never printed it), the weight fold
 * tallies `usage_missing`/`usage_source` coverage as counts inside
 * its weight evidence, `phm fleet router-weights`'s coverage
 * tallies and the usage-gap improvement backlog turn recurring
 * labels into queue items over a 7-day window with lane/repo
 * attribution but no outcome join — so the calibration question the
 * labels exist for went unreported: of the jobs whose retained
 * window recorded each usage-capture gap, what did they go on to
 * do — which gaps precede held merges and first-pass CI at what
 * cost and wall, which precede work that never resolves or still
 * finishes empty, and does a gap label mark a pure metrics blind
 * spot (the work itself healthy) or a symptom of runs that were
 * already failing?
 *
 * foldUsageGapOutcomes is that rollup: one tally per recorded
 * usage_missing label over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The label is the recorded reason only. An outcome joins a cell
 *    when `usage_missing` is non-null; outcomes whose retained
 *    window recorded no capture gap — every finish captured usage,
 *    the gap evidence aged out of the tail, or no finish row
 *    carried the field — contribute to no cell. The untallied
 *    remainder is the no-recorded-gap cohort, never guessed onto a
 *    reason.
 *  - The label marks a recorded gap episode, not the job's final
 *    capture state: the fold's newest-recognized-label rule keeps a
 *    standing gap even when a later finish captured usage (the
 *    explicit null never overwrites), so a recovered job still
 *    tallies under its last recorded gap — `merge_rate` and the
 *    other figures carry that gap-episode cohort's realized
 *    outcome. `usage_known` counts the cell's jobs that still
 *    carry recorded usage evidence beside the standing label —
 *    `tokens_total` or `acus` non-null, which a recovered capture
 *    or a lane billing ACUs without token totals both produce — a
 *    coverage count of the recorded fields, never a rate and never
 *    a claim the gap persists.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most usage-gap cells one fold returns. The producer vocabulary is
 * eight fixed labels today; the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest labels.
 */
export const USAGE_GAP_OUTCOMES_MAX_CELLS = 32;

export interface UsageGapOutcomeTally {
  /** The recorded usage_missing label — dispatchd's job_usage capture-gap vocabulary, verbatim. */
  reason: string;
  /** Outcomes in the set carrying this recorded usage-capture gap as their newest recognized label. */
  jobs: number;
  /** Of those, outcomes still carrying recorded usage evidence beside the standing label (`tokens_total` or `acus` non-null) — a coverage count, never a rate. */
  usage_known: number;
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

interface GapCell {
  reason: string;
  jobs: number;
  usageKnown: number;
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
 * Pure: tally the recorded usage-capture gap across an outcome set.
 * Cells sort by jobs descending then reason ascending; the result is
 * capped at USAGE_GAP_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldUsageGapOutcomes(outcomes: readonly RouterOutcome[]): UsageGapOutcomeTally[] {
  const cells = new Map<string, GapCell>();
  for (const o of outcomes) {
    if (o.usage_missing === null) continue;
    const cell = cells.get(o.usage_missing) ?? {
      reason: o.usage_missing, jobs: 0, usageKnown: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    if (o.tokens_total !== null || o.acus !== null) cell.usageKnown += 1;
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
    cells.set(o.usage_missing, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, USAGE_GAP_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      reason: c.reason,
      jobs: c.jobs,
      usage_known: c.usageKnown,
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
