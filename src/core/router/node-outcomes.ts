/**
 * node-outcomes.ts — fold the node runner's recorded execution
 * verdicts on router outcomes into per-node tallies.
 *
 * The multi-Mac node pool's pack executor appends one
 * `phm-node-runner.v1` finish row per attempt to the job ledger
 * (src/core/drive/nodes/runner.ts, the same metrics/jobs.jsonl every
 * other outcome reads): `job` is the per-claim id
 * (`<jobId>:<token>`), `jobId` the logical queue id the claim worked,
 * `node` the machine that ran the pack, `pack` the pack reference and
 * `outcome` the producer's closed three-word execution verdict —
 * `succeeded` (the pack completed and staged its result artifact),
 * `fenced` (the claim's lease was lost mid-run) or `failed` (the pack
 * errored or its result could not be staged). The outcome fold keeps
 * the newest recognized runner row as `o.node_outcome`/`node_id`/
 * `node_pack` (src/core/router/outcomes.ts): only the `jobId` keys an
 * outcome — the attempt id never mints a phantom outcome — the
 * verdict joins only inside the closed vocabulary (an outside word
 * skips the row entirely, never recorded raw), and the node and pack
 * join independently in the bounded identifier shape, so a malformed
 * value drops to null without discarding the recorded verdict. The
 * receipt is attempt evidence, not a launch or merge decision: it
 * competes with nothing, the newest recognized row replaces the
 * triple wholesale, and claim/leader fencing tokens on the same rows
 * are machinery, never outcome evidence.
 *
 * Until now nothing aggregated the node pool's execution record
 * against realized outcomes. The per-job `node_outcome=`/`node_id=`/
 * `node_pack=` labels answer one job at a time; the weight fold
 * tallies verdicts only as per-(work_class, lane) group evidence
 * (`node_outcomes_known`/`node_verdicts`) and unknown-cohort
 * diagnostics (`unknown_node_outcomes`/`unknown_node_verdicts`),
 * which sees only jobs carrying a work_class or lane join and never
 * attributes a verdict to the machine that ran it; and the node
 * bridge backlog tracks offload leases, not execution verdicts. So
 * the fleet-operations question went unreported: of the work the
 * pool offloaded to each machine, how did the recorded executions
 * resolve — which nodes carry reliable `succeeded` verdicts, which
 * leak `fenced`/`failed` — and did node-attempted jobs still reach
 * their merge, CI, cost and wall evidence through the paths that
 * produce it?
 *
 * foldNodeOutcomes is that rollup: one tally per recorded node over
 * the caller's outcome set — the retained jobs-ledger window `phm
 * router outcomes` reports. It is read-only analysis of evidence
 * already folded; it writes nothing, reads no ledger and touches no
 * network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded verdict only: an outcome joins a
 *    cell when `node_outcome` is non-null — the fold writes the
 *    triple only on a recognized `phm-node-runner.v1` finish row, so
 *    the verdict is the recorded-execution marker. The cell key is
 *    the standing `node_id` — the machine the newest recognized row
 *    named — with `unlabeled` collecting verdicts whose runner row
 *    recorded no usable node label (a missing or out-of-shape `node`
 *    field drops to null without discarding the verdict). Jobs whose
 *    retained window recorded no runner finish join no cell: the
 *    untallied remainder is the never-node-attempted cohort, never
 *    guessed onto a machine.
 *  - `succeeded`/`fenced`/`failed` partition `jobs` — every cohort
 *    outcome carries exactly one standing verdict, so the three
 *    counts always sum to `jobs` and read as the machine's recorded
 *    verdict mix. A job that fenced on one node and succeeded on a
 *    later retry tallies once under the newest row's node and
 *    verdict — the standing record, attempt-level churn stays in the
 *    ledger, never guessed here.
 *  - Node-pack jobs produce result artifacts, not pull requests, so
 *    `merged` stays null for the pure offload cohort — but a job
 *    attempted on the pool can still reach its merge verdict through
 *    another path, so `resolved`/`merge_rate` and the CI, cost, wall
 *    and empty figures cover whatever evidence the retained window
 *    recorded. `merge_rate` is the node-attempted cohort's realized
 *    yield per machine — correlation never a causal claim that the
 *    machine caused the outcome.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - `pack_known` counts the cell's outcomes whose standing runner
 *    row also recorded a pack in the bounded id shape — a coverage
 *    count, never a rate; consumers join `o.node_pack` for which
 *    pack ran.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    `unlabeled` last on ties, then node id, so a refresh re-derives
 *    the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most node cells one fold returns. The pool's machine count is a
 * handful of bounded ids; the cap only bounds a pathological ledger
 * or future pool growth, never the honest machines — `unlabeled`
 * counts as one cell.
 */
export const NODE_OUTCOMES_MAX_CELLS = 24;

/** The cell key for verdicts whose runner row recorded no usable node label. */
export const NODE_OUTCOMES_UNLABELED = 'unlabeled';

export interface NodeOutcomeTally {
  /**
   * The recorded node — the standing runner row's `node` verbatim in
   * the bounded identifier shape, or `unlabeled` when the row that
   * supplied the verdict recorded no usable node label. The
   * machine that ran the job's newest recognized attempt.
   */
  node_id: string;
  /** Outcomes whose standing node verdict names this node. */
  jobs: number;
  /** Of those, standing verdicts recorded `succeeded`. */
  succeeded: number;
  /** Of those, standing verdicts recorded `fenced`. */
  fenced: number;
  /** Of those, standing verdicts recorded `failed`. */
  failed: number;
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
  /** Of those, verdicts whose standing runner row also recorded a pack — a coverage count, never a rate. */
  pack_known: number;
}

interface NodeCell {
  node_id: string;
  jobs: number;
  succeeded: number;
  fenced: number;
  failed: number;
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
  packKnown: number;
}

/**
 * Pure: tally the recorded node-pool machines across an outcome set.
 * An outcome joins the cell its standing `node_id` names — `unlabeled`
 * when the verdict's runner row recorded no usable node — once, since
 * the standing triple comes from a single newest row. Cells sort by
 * jobs descending, `unlabeled` last on ties, then node id; the result
 * is capped at NODE_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and stays
 * null when that denominator is zero — unknown never becomes zero.
 */
export function foldNodeOutcomes(outcomes: readonly RouterOutcome[]): NodeOutcomeTally[] {
  const cells = new Map<string, NodeCell>();
  for (const o of outcomes) {
    if (o.node_outcome === null) continue;
    const nodeId = o.node_id ?? NODE_OUTCOMES_UNLABELED;
    const cell = cells.get(nodeId) ?? {
      node_id: nodeId, jobs: 0, succeeded: 0, fenced: 0, failed: 0,
      resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0, packKnown: 0,
    };
    cell.jobs += 1;
    // The outcome fold admits only the producer's closed three-word
    // vocabulary, so exactly one bucket always increments; a future
    // word outside it would count in jobs alone — visible, never
    // misfiled under failed.
    if (o.node_outcome === 'succeeded') cell.succeeded += 1;
    else if (o.node_outcome === 'fenced') cell.fenced += 1;
    else if (o.node_outcome === 'failed') cell.failed += 1;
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
    if (o.node_pack !== null) cell.packKnown += 1;
    cells.set(nodeId, cell);
  }
  return [...cells.values()]
    .sort((a, b) => {
      if (b.jobs !== a.jobs) return b.jobs - a.jobs;
      // Verdicts whose node label never joined sort last on ties.
      if (a.node_id === NODE_OUTCOMES_UNLABELED || b.node_id === NODE_OUTCOMES_UNLABELED) {
        if (a.node_id !== b.node_id) return a.node_id === NODE_OUTCOMES_UNLABELED ? 1 : -1;
      }
      return a.node_id.localeCompare(b.node_id);
    })
    .slice(0, NODE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      node_id: c.node_id,
      jobs: c.jobs,
      succeeded: c.succeeded,
      fenced: c.fenced,
      failed: c.failed,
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
      pack_known: c.packKnown,
    }));
}
