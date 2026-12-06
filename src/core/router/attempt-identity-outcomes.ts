/**
 * attempt-identity-outcomes.ts — fold the fleet's recorded attempt
 * identities on router outcomes into per-identity tallies of what the
 * jobs sharing one recorded identity went on to resolve to.
 *
 * dispatchd's `claim_identity` spread (contrib/mac/dispatchd.py,
 * contrib/mac/launch_precheck.py) stamps the job's attempt identity on
 * its `claim` row and on the empty gate's `skipped_empty` decline, and
 * the outcome fold keeps the newest recognized value per job as
 * `o.task_hash`/`o.prompt_hash`/`o.base_sha`/`o.rebase_hash`
 * (src/core/router/outcomes.ts) — each joined only in its bounded
 * lowercase hex shape, a malformed value skipped rather than recorded
 * raw:
 *
 *  - `task_hash` is launch_precheck.task_hash's sha256 of the
 *    normalized task text — job id, scheduling attrs, case and
 *    whitespace excluded — so a re-cut under a new job id or a
 *    re-route to another lane keeps the same identity. It is the key
 *    the empty gate's `task_empty_repeat_24h` decline counts over.
 *  - `prompt_hash` is the whole prompt file's sha256 — identical
 *    prompt bytes under the `prompt_empty_same_base_24h` rule.
 *  - `base_sha` is the upstream base commit the identity was computed
 *    against — a qualifier of the prompt identity, not an identity of
 *    the task itself, so it joins cells only as the distinct-base
 *    count, never as a cell key.
 *  - `rebase_hash` is launch_precheck.request_hash's digest on phantom
 *    `RQ-DRAIN-PHX-REB-*` rebase jobs — the job id is normalized out,
 *    so recuts of one rebase request collide on it and the durable
 *    retry cap counts resolved claims under the same key.
 *
 * The dedupe machinery's verdicts are already tallied — the
 * keep-queued hold's `defer_repeat_of` and the terminal no-op's
 * `noop_repeat_of` cite covering job ids (cover-outcomes), the
 * skip-gate decline tallies per reason (skip-decline-outcomes), and
 * the defer/no-op folds tally the verdicts themselves. What nothing
 * tallied is the collision structure the identities exist to expose:
 * how many recorded identities the retained window saw carried by
 * more than one job — the same normalized task text, the same prompt
 * bytes or the same rebase request running under different job ids —
 * and what that repeat cohort went on to do. A task_hash shared by
 * two jobs is the queue holding one task twice: a legitimate retry
 * after a failed or empty first attempt, a recut the dedupe verdicts
 * deliberately let through, or duplicate spend nothing caught. The
 * realized-outcome spread per identity — and whether the resolved
 * members' merge verdicts converged or diverged — is the
 * determinism evidence the fleet's retry machinery implicitly
 * assumes: the same task text merging on one attempt and closing
 * unmerged on another says the outcome moved with something other
 * than the task.
 *
 * foldAttemptIdentityOutcomes is that rollup: one tally per recorded
 * identity value carried by at least two outcomes in the caller's
 * set — the retained jobs-ledger window `phm router outcomes`
 * reports. It is read-only analysis of evidence already folded; it
 * writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded identity repeat only: an identity
 *    value joins a cell when at least two outcomes in the set carry
 *    it. Singleton identities — the common case, one job per task —
 *    join no cell: the untallied remainder is the no-repeat cohort,
 *    never a zero-filled row. An outcome joins one cell per
 *    non-null identity field it carries — a rebase job recording
 *    task, prompt and rebase identities is a member of three cells,
 *    once each.
 *  - `identity` is the recorded digest verbatim — the bounded hex
 *    shape the outcome fold already enforced — the join key back to
 *    metrics/jobs.jsonl, never truncated or guessed. `kind` keeps the
 *    three vocabularies disjoint even if a digest string ever
 *    collided across fields.
 *  - `members` counts the cell's outcomes — one per job, since the
 *    outcome set carries one record per job. `lanes` is the sorted
 *    set of distinct recorded lane labels across members — a
 *    re-route keeps the task identity while changing the lane, so a
 *    multi-lane cell is the recorded re-route evidence; `bases` is
 *    the count of distinct recorded `base_sha` values across members
 *    — repeats that crossed an upstream commit versus exact-base
 *    repeats the empty gate's same-base rules key on. Both stay
 *    honest-empty when no member recorded the field.
 *  - The merge verdicts classify under the weight fold's own held
 *    rule: `merged === true` with `reverted !== true` is held,
 *    `merged === true` with `reverted === true` is reverted,
 *    `merged === false` closed-unmerged, `merged === null`
 *    unresolved. `resolved` counts the merged-non-null members,
 *    `merge_rate` held over resolved and stays null when no member
 *    recorded a verdict — never zero-filled. `verdicts` counts the
 *    distinct realized verdict classes among the resolved members —
 *    1 when every resolved member landed the same verdict
 *    (converged), more when the repeat cohort diverged, 0 when no
 *    member resolved. These are realized-outcome tallies, never
 *    causal claims that the identity caused the verdict.
 *  - The dedupe-catch counts are the members' standing verdicts,
 *    orthogonal to merge verdicts — a declined or held job can
 *    still merge through another path and keeps its verdict flag:
 *    `deferred` counts members whose standing verdict is a
 *    keep-queued hold, `noop` members whose standing verdict is a
 *    terminal no-op, `skipped` members whose standing verdict is a
 *    skip-gate decline. They answer how much of the repeat cohort
 *    the dedupe machinery caught versus let run — coverage counts,
 *    never rates over a guessed denominator.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *    Repeat members mostly did run, so the denominators read as
 *    coverage, not a zero.
 *  - Deterministic order: cells sort by members descending, then
 *    kind, then identity, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most identity cells one fold returns. Recorded repeats are the
 * exception — the dedupe machinery exists to keep them rare — so the
 * cap only bounds a pathological ledger or a dedupe regression,
 * never the honest collisions.
 */
export const ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS = 32;

/** The recorded attempt-identity field a cell tallies: task text, prompt bytes or rebase request. */
export type AttemptIdentityKind = 'task' | 'prompt' | 'rebase';

export interface AttemptIdentityOutcomeTally {
  /** Which recorded attempt identity the cell tallies — `task` for `task_hash`, `prompt` for `prompt_hash`, `rebase` for `rebase_hash`. */
  kind: AttemptIdentityKind;
  /** The recorded digest verbatim — the bounded hex value the outcome fold joined, the join key back to metrics/jobs.jsonl. */
  identity: string;
  /** Outcomes in the set carrying this identity — the repeat cohort's size, at least 2 by construction. */
  members: number;
  /** The sorted distinct recorded lane labels across members — the re-route evidence; empty when no member recorded a lane. */
  lanes: string[];
  /** The count of distinct recorded `base_sha` values across members — 0 when no member recorded a base. */
  bases: number;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no member recorded a merge verdict. */
  merge_rate: number | null;
  /** The distinct realized merge-verdict classes among resolved members — held, reverted and closed-unmerged counted separately; 1 converged, more diverged, 0 when none resolved. */
  verdicts: number;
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
  /** Of those, members whose standing verdict is a recorded keep-queued hold (`deferred === true`). */
  deferred: number;
  /** Of those, members whose standing verdict is a recorded terminal no-op (`noop === true`). */
  noop: number;
  /** Of those, members whose standing verdict is a recorded skip-gate decline (`skipped === true`). */
  skipped: number;
}

/** The merge-verdict class a resolved member realized — the weight fold's held rule. */
type MergeVerdictClass = 'held' | 'reverted' | 'closed';

const mergeVerdictClass = (o: RouterOutcome): MergeVerdictClass | null => {
  if (o.merged === null) return null;
  if (!o.merged) return 'closed';
  return o.reverted === true ? 'reverted' : 'held';
};

interface IdentityCell {
  kind: AttemptIdentityKind;
  identity: string;
  members: RouterOutcome[];
}

/**
 * Pure: tally the recorded attempt identities carried by more than
 * one outcome across an outcome set. Cells sort by members
 * descending, then kind, then identity; the result is capped at
 * ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and stays
 * null when that denominator is zero — unknown never becomes zero.
 */
export function foldAttemptIdentityOutcomes(outcomes: readonly RouterOutcome[]): AttemptIdentityOutcomeTally[] {
  const fields: readonly { kind: AttemptIdentityKind; pick: (o: RouterOutcome) => string | null }[] = [
    { kind: 'task', pick: (o) => o.task_hash },
    { kind: 'prompt', pick: (o) => o.prompt_hash },
    { kind: 'rebase', pick: (o) => o.rebase_hash },
  ];
  const cells = new Map<string, IdentityCell>();
  for (const o of outcomes) {
    for (const { kind, pick } of fields) {
      const identity = pick(o);
      if (identity === null) continue;
      const key = `${kind}\n${identity}`;
      const cell = cells.get(key) ?? { kind, identity, members: [] };
      cell.members.push(o);
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .filter((c) => c.members.length >= 2)
    .sort((a, b) => b.members.length - a.members.length || a.kind.localeCompare(b.kind) || a.identity.localeCompare(b.identity))
    .slice(0, ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS)
    .map((c) => {
      let resolved = 0;
      let held = 0;
      let reverted = 0;
      const verdicts = new Set<MergeVerdictClass>();
      let ciKnown = 0;
      let ciPass = 0;
      let costKnown = 0;
      let costSum = 0;
      let wallKnown = 0;
      let wallSum = 0;
      let emptyKnown = 0;
      let empty = 0;
      let deferred = 0;
      let noop = 0;
      let skipped = 0;
      const lanes = new Set<string>();
      const bases = new Set<string>();
      for (const o of c.members) {
        const verdict = mergeVerdictClass(o);
        if (verdict !== null) {
          resolved += 1;
          verdicts.add(verdict);
          if (verdict === 'held') held += 1;
          else if (verdict === 'reverted') reverted += 1;
        }
        if (o.ci_first_pass !== null) { ciKnown += 1; if (o.ci_first_pass) ciPass += 1; }
        if (o.cost_usd !== null) { costKnown += 1; costSum += o.cost_usd; }
        if (o.wall_s !== null) { wallKnown += 1; wallSum += o.wall_s; }
        if (o.empty !== null) { emptyKnown += 1; if (o.empty) empty += 1; }
        if (o.deferred === true) deferred += 1;
        if (o.noop === true) noop += 1;
        if (o.skipped === true) skipped += 1;
        if (o.lane !== null) lanes.add(o.lane);
        if (o.base_sha !== null) bases.add(o.base_sha);
      }
      return {
        kind: c.kind,
        identity: c.identity,
        members: c.members.length,
        lanes: [...lanes].sort(),
        bases: bases.size,
        resolved,
        held,
        reverted,
        merge_rate: resolved === 0 ? null : round6(held / resolved),
        verdicts: verdicts.size,
        ci_first_pass_known: ciKnown,
        ci_first_pass_rate: ciKnown === 0 ? null : round6(ciPass / ciKnown),
        cost_known: costKnown,
        cost_usd_mean: costKnown === 0 ? null : round6(costSum / costKnown),
        wall_known: wallKnown,
        wall_s_mean: wallKnown === 0 ? null : round6(wallSum / wallKnown),
        empty_known: emptyKnown,
        empty,
        empty_rate: emptyKnown === 0 ? null : round6(empty / emptyKnown),
        deferred,
        noop,
        skipped,
      };
    });
}
