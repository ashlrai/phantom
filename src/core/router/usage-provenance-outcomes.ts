/**
 * usage-provenance-outcomes.ts — fold the finish row's recorded
 * usage provenance labels on router outcomes into per-label
 * tallies.
 *
 * dispatchd's `job_usage` stamps every finish row with the
 * measurement path that supplied the usage block and, when the
 * token total stayed unknowable, the capture-gap reason
 * (contrib/mac/dispatchd.py): `usage_source` names the path —
 * `devin-sessions-db` (the CLI's own sessions database),
 * `claude-result-json` (the type=result row's usage block) or
 * `tokens-line` (the 'tokens used' log line) — and `usage_missing`
 * names why usage stayed unknowable — `devin-session-db-missing`,
 * `devin-session-db-unreadable`, `devin-no-session-for-worktree`,
 * `devin-usage-incomplete`, `devin-usage-not-reported`,
 * `claude-usage-incomplete`, `claude-result-not-in-log` or
 * `tokens-line-not-in-log`, the producer's closed capture-gap
 * vocabulary today. The outcome fold keeps the newest explicit
 * bounded label for each field like the other finish fields
 * (src/core/router/outcomes.ts).
 *
 * The fields are complementary halves of one capture record: a
 * path that delivered a token total records `usage_source` with
 * `usage_missing` null; a path that was consulted but could not
 * total tokens records both — `usage_source` names the path that
 * answered (the sessions DB or the result row was read) while
 * `usage_missing` names the gap (`devin-usage-incomplete`,
 * `claude-usage-incomplete`) — and a finish whose usage stayed
 * wholly unmeasured records only `usage_missing`. Until now the
 * two labels reached only the per-job outcome row, the weight
 * fold's outcome-free top-label diagnostics (`usage_missing`/
 * `usage_sources` — job counts per recorded label across every
 * folded outcome, never joined to merge, CI, cost or wall
 * evidence) and the `costs`/`token_mix` blocks' figure means.
 * Nothing answered the capture-completeness question the
 * receipts exist for: of the jobs whose usage came through each
 * recorded measurement path and of the jobs each recorded
 * capture-gap reason covers, which precede held merges and
 * first-pass CI at what cost and wall — and which precede work
 * that never resolves or still finishes empty?
 *
 * foldUsageProvenanceOutcomes is that rollup: one tally per
 * recorded (kind, label) cell over the caller's outcome set —
 * the retained jobs-ledger window `phm router outcomes`
 * reports. `kind` is `source` when the cell tallies a recorded
 * `usage_source` label and `missing` when it tallies a recorded
 * `usage_missing` label; an outcome joins one cell per recorded
 * field — up to two cells when both labels stand, the
 * consulted-but-incomplete pair — and outcomes carrying neither
 * join no cell: the untallied remainder is the
 * no-provenance-recorded cohort (never finished with a usage
 * block, batch members whose session aggregate carries no
 * per-member labels, pre-field rows and evidence that aged out
 * of the tail), never guessed onto a label. It is read-only
 * analysis of evidence already folded; it writes nothing, reads
 * no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The label is the recorded bounded identifier verbatim —
 *    the fold records whatever bounded label a producer wrote,
 *    so cells are not restricted to the producer's closed
 *    vocabulary today and a future capture path or gap reason
 *    lands as its own visible cell.
 *  - `paired` counts the cell's outcomes whose sibling
 *    provenance field is also recorded — a `source` cell's jobs
 *    that also carry a `usage_missing` reason, a `missing`
 *    cell's jobs that also carry a `usage_source` path — the
 *    consulted-but-incomplete capture cohort, a coverage count
 *    never a rate.
 *  - `tokens_known` counts the cell's outcomes carrying a
 *    recorded `tokens_total` — the usage-figure coverage inside
 *    the label's cohort. A `missing` cell reads 0 by the
 *    producer's contract (a recorded gap means the total stayed
 *    unknowable) but the count reports what the ledger actually
 *    holds, never the contract's assumption; a `source` cell's
 *    count shows how often the path delivered a token total
 *    versus only partial figures (the devin path can still
 *    record `acus` when tokens stay unknowable).
 *  - 'unknown' never counts. `resolved` counts only outcomes
 *    whose standing merge verdict is recorded (`merged`
 *    non-null); `merge_rate` is held merges over resolved and
 *    stays null when no verdict was recorded — never
 *    zero-filled. Held follows the weight fold's own convention:
 *    `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *    The label describes the job's newest recorded finish
 *    provenance — a job whose usage came through `tokens-line`
 *    and then merged still tallies, so merge_rate is the
 *    recorded-provenance cohort's realized yield, correlation
 *    never a causal claim that the capture path produced the
 *    outcome.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by
 *    `cost_known`, `wall_s_mean` by `wall_known` and
 *    `empty_rate` by `empty_known` — each null when its
 *    denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    kind (`missing` before `source`), then label, so a refresh
 *    re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most usage-provenance cells one fold returns. The recorded
 * vocabulary is a handful of labels — the producer's three
 * measurement paths and its capture-gap reasons today; the cap
 * only bounds a pathological ledger or future vocabulary
 * growth, never the honest labels.
 */
export const USAGE_PROVENANCE_OUTCOMES_MAX_CELLS = 32;

/**
 * Which recorded provenance field a cell tallies: `source` is a
 * recorded `usage_source` measurement-path label,
 * `missing` a recorded `usage_missing` capture-gap reason.
 */
export type UsageProvenanceKind = 'source' | 'missing';

export interface UsageProvenanceOutcomeTally {
  /** The recorded provenance field this cell tallies — `usage_source` or `usage_missing`. */
  kind: UsageProvenanceKind;
  /** The recorded bounded label verbatim (`devin-sessions-db`, `tokens-line-not-in-log`, ...). */
  label: string;
  /** Outcomes in the set carrying this recorded (kind, label) pair — one cell per recorded field, up to two per outcome. */
  jobs: number;
  /** Of those, outcomes whose sibling provenance field is also recorded — the consulted-but-incomplete capture cohort, a coverage count never a rate. */
  paired: number;
  /** Of those, outcomes carrying a recorded token total (`tokens_total` non-null) — the usage-figure coverage inside the label's cohort. */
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

interface UsageCell {
  kind: UsageProvenanceKind;
  label: string;
  jobs: number;
  paired: number;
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

/**
 * Pure: tally the recorded usage-provenance labels across an
 * outcome set. Cells sort by jobs descending, then kind
 * (`missing` before `source`), then label; the result is capped
 * at USAGE_PROVENANCE_OUTCOMES_MAX_CELLS with the largest cells
 * kept.
 */
export function foldUsageProvenanceOutcomes(outcomes: readonly RouterOutcome[]): UsageProvenanceOutcomeTally[] {
  const cells = new Map<string, UsageCell>();
  const cellFor = (kind: UsageProvenanceKind, label: string): UsageCell => {
    // '|' cannot appear in either recorded field: kind is the
    // closed two-value set and label joins only in the bounded
    // ledger-label shape [a-z0-9_.-].
    const key = `${kind}|${label}`;
    const existing = cells.get(key);
    if (existing !== undefined) return existing;
    const cell: UsageCell = {
      kind, label, jobs: 0, paired: 0, tokensKnown: 0,
      resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
    };
    cells.set(key, cell);
    return cell;
  };
  const tally = (cell: UsageCell, o: RouterOutcome, paired: boolean): void => {
    cell.jobs += 1;
    if (paired) cell.paired += 1;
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
  };
  for (const o of outcomes) {
    if (o.usage_source !== null) {
      tally(cellFor('source', o.usage_source), o, o.usage_missing !== null);
    }
    if (o.usage_missing !== null) {
      tally(cellFor('missing', o.usage_missing), o, o.usage_source !== null);
    }
  }
  return [...cells.values()]
    .sort((a, b) => {
      if (b.jobs !== a.jobs) return b.jobs - a.jobs;
      if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
      return a.label.localeCompare(b.label);
    })
    .slice(0, USAGE_PROVENANCE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      kind: c.kind,
      label: c.label,
      jobs: c.jobs,
      paired: c.paired,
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
