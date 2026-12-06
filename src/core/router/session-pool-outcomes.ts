/**
 * session-pool-outcomes.ts — fold the session pool's recorded
 * execution verdicts on router outcomes into per-verdict tallies.
 *
 * The node session pool runs queued node-queue tasks through
 * sequential worker contexts (`phm fleet session run`,
 * src/core/fleet/session-pool.ts) and appends one
 * `fleet.session-pool.v1` finish row per attempt to the job ledger —
 * the same metrics/jobs.jsonl every other outcome reads. Under the
 * producer's dual-id contract `job` is the per-attempt id
 * (`<sessionId>:<n>` — session machinery) and `jobId` the logical
 * queue id the attempt worked (`ready:<job>:<attempt>`), so the
 * outcome fold keys the row on `jobId` and keeps the finish row's
 * `outcome` word as `o.session_pool_outcome` plus the pool run's id
 * as `o.session_pool_id` (src/core/router/outcomes.ts): the verdict
 * joins only on a `finish` event inside the producer's closed
 * two-word vocabulary — `completed` (the attempt's run returned a
 * result reference and the queue accepted the completion) and
 * `lease-expiry` (the pool stopped or failed with the task still in
 * flight; its claim expires and the work becomes routable again
 * uncompleted) — the newest recognized finish row replaces the pair
 * wholesale, and an outside word or any other event skips the row
 * entirely, never recorded raw.
 *
 * Until now that standing verdict reached only the per-job
 * `session_pool_outcome=`/`session_pool_id=` labels and the
 * session-lease backlog's unjoined lease-expiry counts — nothing
 * aggregated the pool's execution record against realized outcomes.
 * The sibling `nodes` block tallies the node runner's per-machine
 * verdicts (`phm-node-runner.v1`, a different producer with its own
 * three-word vocabulary and node/pack identity); the session pool's
 * only recorded per-task discriminator is the verdict word itself —
 * `sessionId` is a fresh run id per `phm fleet session run`
 * invocation, so per-session cells would be singletons — leaving the
 * fleet-operations question unreported: of the work the pool
 * attempted, how do recorded `completed` finishes resolve versus
 * recorded `lease-expiry` losses — do lease-expired tasks still
 * reach their merge, CI, cost and wall evidence through the paths
 * that produce them, or does the lost lease mark the cohort that
 * never lands?
 *
 * foldSessionPoolOutcomes is that rollup: one tally per recorded
 * verdict over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded verdict only: an outcome joins a
 *    cell when `session_pool_outcome` is non-null — the fold writes
 *    the pair only on a recognized `fleet.session-pool.v1` finish
 *    row, so the verdict is the recorded-execution marker. The cell
 *    key is the standing verdict word verbatim. Jobs whose retained
 *    window recorded no pool finish join no cell: the untallied
 *    remainder is the never-pooled cohort, never guessed onto a
 *    verdict.
 *  - `completed`/`lease-expiry` partition `jobs` — every cohort
 *    outcome carries exactly one standing verdict, so the two
 *    counts always sum to `jobs` and read as the pool's recorded
 *    verdict mix. A job that lease-expired on one attempt and
 *    completed on a later retry tallies once under the newest
 *    row's verdict — the standing record, attempt-level churn stays
 *    in the ledger, never guessed here.
 *  - Pooled tasks produce queue result references, not pull
 *    requests, so `merged` stays null for the pure offload cohort —
 *    but a pooled job can still reach its merge verdict through
 *    another path, so `resolved`/`merge_rate` and the CI, cost,
 *    wall and empty figures cover whatever evidence the retained
 *    window recorded. `merge_rate` is the pool-attempted cohort's
 *    realized yield per verdict — correlation never a causal claim
 *    that the verdict caused the outcome.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - `session_known` counts the cell's outcomes whose standing
 *    finish row also recorded a usable pool-run id — a coverage
 *    count, never a rate; consumers join `o.session_pool_id` for
 *    which run attempted the task.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then
 *    verdict, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most session-pool cells one fold returns. The producer vocabulary
 * is closed at two verdicts (`completed`, `lease-expiry` —
 * SessionPoolEvent.outcome); the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest verdicts.
 */
export const SESSION_POOL_OUTCOMES_MAX_CELLS = 4;

export interface SessionPoolOutcomeTally {
  /**
   * The recorded session-pool verdict — the outcome's standing
   * `session_pool_outcome` verbatim in the producer's closed
   * vocabulary: `completed` (the attempt finished and the queue
   * accepted its result) or `lease-expiry` (the pool stopped or
   * failed mid-task; the claim expired uncompleted).
   */
  session_pool_outcome: string;
  /** Outcomes in the set whose standing recorded pool verdict is this word. */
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
  /** Of those, verdicts whose standing finish row also recorded a pool-run id — a coverage count, never a rate. */
  session_known: number;
}

interface SessionPoolCell {
  verdict: string;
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
  sessionKnown: number;
}

/**
 * Pure: tally the standing recorded session-pool verdict across an
 * outcome set. An outcome joins the cell its standing
 * `session_pool_outcome` names, once, since the standing pair comes
 * from a single newest recognized finish row. Cells sort by jobs
 * descending then verdict ascending; the result is capped at
 * SESSION_POOL_OUTCOMES_MAX_CELLS with the largest cells kept.
 * `== null` covers the absent key too: hand-built outcome records in
 * older suites predate the field and leave it undefined, which reads
 * the same as the recorded-null the fold emits. Every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldSessionPoolOutcomes(outcomes: readonly RouterOutcome[]): SessionPoolOutcomeTally[] {
  const cells = new Map<string, SessionPoolCell>();
  for (const o of outcomes) {
    // `== null` covers the absent key too: hand-built outcome records
    // in older suites predate the field and leave it undefined, which
    // reads the same as the recorded-null the fold emits.
    const verdict = o.session_pool_outcome;
    if (verdict == null) continue;
    const cell = cells.get(verdict) ?? {
      verdict, jobs: 0,
      resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0, sessionKnown: 0,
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
    if (o.session_pool_id != null) cell.sessionKnown += 1;
    cells.set(verdict, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.verdict.localeCompare(b.verdict))
    .slice(0, SESSION_POOL_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      session_pool_outcome: c.verdict,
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
      session_known: c.sessionKnown,
    }));
}
