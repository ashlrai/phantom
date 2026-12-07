/**
 * usage-provenance-outcomes.ts — fold the finish row's recorded usage
 * provenance labels on router outcomes into per-label tallies.
 *
 * Every finish row dispatchd writes spreads `job_usage()`'s usage
 * block (contrib/mac/dispatchd.py, mirrored in the outcome fold): the
 * token fields behind `tokens_total`, the Devin lane's billed `acus`,
 * and the two bounded provenance labels this block tallies —
 * `usage_source`, the measurement path that supplied the usage
 * (`devin-sessions-db`, `claude-result-json`, `tokens-line`), and
 * `usage_missing`, the recorded reason the token total stayed
 * unknowable (`devin-session-db-missing`,
 * `devin-session-db-unreadable`, `devin-no-session-for-worktree`,
 * `devin-usage-incomplete`, `devin-usage-not-reported`,
 * `claude-usage-incomplete`, `claude-result-not-in-log`,
 * `tokens-line-not-in-log`). The two labels are independent evidence,
 * not a partition: the Devin lane records `usage_source =
 * devin-sessions-db` and `usage_missing = devin-usage-incomplete` on
 * the same finish when its sessions.db answered with billed ACUs but
 * a response lacked token metrics, so one outcome can carry both —
 * the source names where the fleet looked, the missing label names
 * why the total stayed unknowable. The outcome fold keeps the newest
 * row carrying a bounded identifier label for each field
 * (src/core/router/outcomes.ts), so the pair is the job's standing
 * recorded provenance — kept even when a later finish produced a
 * diff, since a row without a recognized label never clears it.
 *
 * Until now the pair reached only three places: nowhere on the
 * per-job line — `outcomeLine` prints neither label — the weight
 * fold's `usage_missing`/`usage_sources` top-label diagnostics,
 * which tally the raw label counts across every outcome but join
 * them to no outcome evidence, and this report's own token-mix and
 * cost blocks, which roll the measured figures without ever naming
 * which measurement path produced them or which capture gap left a
 * job unmeasured. Nothing answered the capture-completeness question
 * the labels exist for: of the jobs whose usage arrived through each
 * recorded measurement path, and of the jobs whose token total stayed
 * unknowable for each recorded reason, which recorded provenance
 * labels precede held merges and first-pass CI, which precede work
 * that never resolves or still finishes empty — and did the capture
 * gap cohort still record a token total through another attempt or
 * fallback, or is the missing label a true coverage hole?
 *
 * foldUsageProvenanceOutcomes is that rollup: one tally per recorded
 * (kind, label) pair over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. `kind` is
 * `source` when the cell tallies a recorded `usage_source` label and
 * `missing` when it tallies a recorded `usage_missing` label; an
 * outcome carrying both joins one cell of each kind, like the cost
 * fold's per-signal bands. It is read-only analysis of evidence
 * already folded; it writes nothing, reads no ledger and touches no
 * network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The label is the recorded value only, verbatim in the bounded
 *    identifier-label shape the fold accepts. An outcome joins a
 *    cell when the matching field is non-null; outcomes whose
 *    retained window recorded no provenance label — pre-field rows,
 *    or evidence that aged out of the tail — contribute to no cell.
 *    The untallied remainder is the no-recorded-provenance cohort,
 *    never guessed onto a path or a gap; the producer's own
 *    `usage_missing` vocabulary is itself a set of cells, distinct
 *    from missing evidence.
 *  - The labels are attempt evidence, not terminal verdicts: they
 *    stay recorded after a later attempt measures usage or merges,
 *    so a job that missed usage once and then merged still tallies —
 *    `merge_rate` is the recorded-provenance cohort's realized
 *    yield, correlation never a causal claim that the label produced
 *    the outcome.
 *  - `tokens_known` is the capture-success count: of the cell's
 *    jobs, how many recorded a `tokens_total` — the usage block's
 *    own total. A `missing` cell whose `tokens_known` is nonzero
 *    read a gap the job later filled through another attempt or the
 *    Devin lane's tokens-line fallback; a `source` cell's
 *    `tokens_known` shows whether the named path actually delivered
 *    the total it claims. It is a coverage count like `cost_known`,
 *    never a rate over a guessed denominator.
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
 *  - Deterministic order: cells sort by jobs descending, then kind
 *    (`missing` before `source`), then label, so a refresh
 *    re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most usage-provenance cells one fold returns. The producers'
 * provenance vocabulary is a small closed set — three measurement
 * paths (`devin-sessions-db`, `claude-result-json`, `tokens-line`)
 * and eight capture-gap reasons today — so the cap only bounds a
 * pathological ledger or future vocabulary growth, never the honest
 * labels.
 */
export const USAGE_PROVENANCE_OUTCOMES_MAX_CELLS = 24;

/** Which recorded provenance label a cell tallies: a measurement path or a capture-gap reason. */
export type UsageProvenanceKind = 'source' | 'missing';

export interface UsageProvenanceOutcomeTally {
  /** `source` when the cell tallies a recorded `usage_source` measurement path, `missing` when it tallies a recorded `usage_missing` capture-gap reason. */
  kind: UsageProvenanceKind;
  /** The recorded provenance label verbatim — the bounded identifier label the outcome fold joined. */
  label: string;
  /** Outcomes in the set carrying this recorded label. */
  jobs: number;
  /** Of those, outcomes with a recorded `tokens_total` — the usage block's own total, the capture-success count. */
  tokens_known: number;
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

interface UsageProvenanceCell {
  kind: UsageProvenanceKind;
  label: string;
  jobs: number;
  tokensKnown: number;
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

const blankCell = (kind: UsageProvenanceKind, label: string): UsageProvenanceCell => ({
  kind, label, jobs: 0, tokensKnown: 0,
  resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
});

const tallyInto = (cells: Map<string, UsageProvenanceCell>, kind: UsageProvenanceKind, label: string, o: RouterOutcome): void => {
  const key = `${kind}${label}`;
  const cell = cells.get(key) ?? blankCell(kind, label);
  cell.jobs += 1;
  if (o.tokens_total !== null) cell.tokensKnown += 1;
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
  cells.set(key, cell);
};

const KIND_ORDER: Record<UsageProvenanceKind, number> = { missing: 0, source: 1 };

/**
 * Pure: tally the recorded usage provenance labels across an outcome
 * set. An outcome joins a `source` cell for its recorded
 * `usage_source` and a `missing` cell for its recorded
 * `usage_missing` — both when it carries both, like the cost fold's
 * per-signal bands. Cells sort by jobs descending, then kind
 * (`missing` before `source`), then label; the result is capped at
 * USAGE_PROVENANCE_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and stays
 * null when that denominator is zero — unknown never becomes zero.
 */
export function foldUsageProvenanceOutcomes(outcomes: readonly RouterOutcome[]): UsageProvenanceOutcomeTally[] {
  const cells = new Map<string, UsageProvenanceCell>();
  for (const o of outcomes) {
    if (o.usage_missing !== null) tallyInto(cells, 'missing', o.usage_missing, o);
    if (o.usage_source !== null) tallyInto(cells, 'source', o.usage_source, o);
  }
  return [...cells.values()]
    .sort((a, b) =>
      b.jobs - a.jobs
      || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
      || a.label.localeCompare(b.label))
    .slice(0, USAGE_PROVENANCE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      kind: c.kind,
      label: c.label,
      jobs: c.jobs,
      tokens_known: c.tokensKnown,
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
