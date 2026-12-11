/**
 * Delivery cost joined to proposal outcomes — the "leverage per unit of
 * cost" evidence the self-improvement roadmap names
 * (docs/architecture/context-and-self-improvement.md §5). The outcome
 * ledger records what a proposal's declared metric did; this module joins
 * each scored proposal back to the task record that delivered it and
 * reports the cost figures that record carries, per proposal kind.
 *
 * The join is deterministic and matches the registration contract in
 * backlog-sync.ts: a backlog-carrying task of either delivery lane becomes
 * a registered proposal under `backlogProposalId(task.id)`, so the same
 * hash maps task → proposalId here. Only tasks with a non-empty
 * `backlogItemId` can have registered (registration requires the item's
 * metric), so the cost map holds exactly the self-improvement deliveries.
 * Proposals registered any other way (`phm improve register`,
 * `improve propose` PRs) have no task record and stay unpriced — unknown,
 * never zero.
 *
 * Honesty rules:
 * - Devin `session.acusConsumed` is the session's last-read measured ACU
 *   figure. The `maxAcu` cap is a budget bound, never spend, and is never
 *   substituted; an absent or invalid reading stays null.
 * - Cloud `estimatedCostUsd` is the flat per-session estimate fixed at
 *   launch — an estimate, not measured spend. It is reported as such and
 *   never mixed into ACU totals (the units are not comparable).
 * - A "per net improvement" ratio divides a kind's recorded cost-known
 *   spend by (improved − regressed) inside that same cost-known subset.
 *   Spend on unmeasured or unchanged deliveries counts in the numerator —
 *   the ratio is cost per unit of *measured* net improvement, conservative
 *   by construction. It is null unless the subset shows a positive net and
 *   at least one recorded figure; a ratio is never fabricated from
 *   partial evidence.
 */
import { isValidDevinAcu } from '../devin/types.js';
import { backlogProposalId } from './backlog-sync.js';
import type { ProposalOutcome } from './outcomes.js';

/** The cloud-lane slice of a task record this join reads. CloudTaskV1 satisfies it. */
export interface ProposalCostCloudTask {
  id: string;
  backlogItemId?: string | null;
  /** Launch-time USD estimate; non-number or negative readings stay unknown. */
  estimatedCostUsd?: unknown;
}

/** The devin-lane slice of a task record this join reads. DevinTaskV1 satisfies it. */
export interface ProposalCostDevinTask {
  id: string;
  backlogItemId?: string | null;
  /** Last-read session snapshot; only acusConsumed is read. */
  session?: { acusConsumed?: unknown } | null;
  /** SessionCreateRequest.devin_mode pinned at launch. */
  devinMode?: unknown;
}

export type ProposalDeliveryLane = 'cloud' | 'devin';

export interface ProposalDeliveryCost {
  proposalId: string;
  /** Which delivery lane produced the carrier PR. */
  lane: ProposalDeliveryLane;
  /** Devin session's recorded ACU consumption; null = unknown (the cap is never substituted). */
  acus: number | null;
  /** Cloud launch-time USD estimate — an estimate, never measured spend; null on Devin tasks. */
  estimatedCostUsd: number | null;
  /** Devin session mode pinned at launch ('normal'|'fast'|'lite'|'ultra'); null on cloud tasks or unrecorded. */
  devinMode: string | null;
}

const DEVIN_MODES: ReadonlySet<string> = new Set(['normal', 'fast', 'lite', 'ultra']);

/** A recorded non-negative finite USD figure; anything else is unknown. */
function usdOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Map every backlog-carrying delivery task to the proposalId the ledger
 * registered it under. First write wins on a (practically impossible)
 * cross-lane id collision so the map stays deterministic. Total: malformed
 * rows are skipped, never thrown on.
 */
export function proposalDeliveryCosts(opts: {
  cloud?: readonly ProposalCostCloudTask[];
  devin?: readonly ProposalCostDevinTask[];
} = {}): Map<string, ProposalDeliveryCost> {
  const costs = new Map<string, ProposalDeliveryCost>();
  const put = (taskId: string, cost: Omit<ProposalDeliveryCost, 'proposalId'>): void => {
    if (typeof taskId !== 'string' || taskId === '') return;
    const proposalId = backlogProposalId(taskId);
    if (!costs.has(proposalId)) costs.set(proposalId, { proposalId, ...cost });
  };
  for (const t of opts.cloud ?? []) {
    if (typeof t.backlogItemId !== 'string' || t.backlogItemId === '') continue;
    put(t.id, { lane: 'cloud', acus: null, estimatedCostUsd: usdOrNull(t.estimatedCostUsd), devinMode: null });
  }
  for (const t of opts.devin ?? []) {
    if (typeof t.backlogItemId !== 'string' || t.backlogItemId === '') continue;
    const rawAcus = t.session?.acusConsumed;
    const acus = isValidDevinAcu(rawAcus) ? rawAcus : null;
    const devinMode = typeof t.devinMode === 'string' && DEVIN_MODES.has(t.devinMode) ? t.devinMode : null;
    put(t.id, { lane: 'devin', acus, estimatedCostUsd: null, devinMode });
  }
  return costs;
}

export interface ProposalKindCost {
  kind: string;
  /** All scored outcomes of this kind (priced + unpriced). */
  outcomes: number;
  measured: number;
  improved: number;
  regressed: number;
  unchanged: number;
  unknown: number;
  /** Outcomes that joined a delivery-cost cell. */
  priced: number;
  cloudPriced: number;
  devinPriced: number;
  /** Devin-lane evidence: priced outcomes with a recorded ACU figure. */
  acusKnown: number;
  /** Sum of recorded ACUs over acusKnown; null when acusKnown is 0 — never a fabricated 0. */
  acusTotal: number | null;
  /** Within the acus-known subset: measured improved/regressed counts. */
  acusImproved: number;
  acusRegressed: number;
  /** acusTotal / (acusImproved − acusRegressed); null unless the subset nets positive. */
  acusPerNetImprovement: number | null;
  /** Cloud-lane evidence: priced outcomes with a recorded launch estimate. */
  estUsdKnown: number;
  /** Sum of recorded estimates over estUsdKnown; null when estUsdKnown is 0. */
  estUsdTotal: number | null;
  estUsdImproved: number;
  estUsdRegressed: number;
  /** estUsdTotal / (estUsdImproved − estUsdRegressed); null unless the subset nets positive. */
  estUsdPerNetImprovement: number | null;
}

export interface ProposalCostReport {
  /** Scored outcomes joined to a delivery task. */
  priced: number;
  /** Scored outcomes with no task join (manual proposals, absent stores). */
  unpriced: number;
  /** Report-level totals across all priced outcomes (per-lane units kept separate). */
  acusKnown: number;
  acusTotal: number | null;
  estUsdKnown: number;
  estUsdTotal: number | null;
  /** Per-kind cells, priced-descending then kind-ascending. */
  kinds: ProposalKindCost[];
}

interface KindAcc {
  kind: string;
  outcomes: number;
  measured: number;
  improved: number;
  regressed: number;
  unchanged: number;
  unknown: number;
  priced: number;
  cloudPriced: number;
  devinPriced: number;
  acusKnown: number;
  acusTotal: number;
  acusImproved: number;
  acusRegressed: number;
  estUsdKnown: number;
  estUsdTotal: number;
  estUsdImproved: number;
  estUsdRegressed: number;
}

const emptyKind = (kind: string): KindAcc => ({
  kind, outcomes: 0, measured: 0, improved: 0, regressed: 0, unchanged: 0, unknown: 0,
  priced: 0, cloudPriced: 0, devinPriced: 0,
  acusKnown: 0, acusTotal: 0, acusImproved: 0, acusRegressed: 0,
  estUsdKnown: 0, estUsdTotal: 0, estUsdImproved: 0, estUsdRegressed: 0,
});

/** Cost per unit of net measured improvement; null unless the subset nets positive. */
function perNet(total: number, known: number, improved: number, regressed: number): number | null {
  const net = improved - regressed;
  return known > 0 && net > 0 ? total / net : null;
}

/**
 * Fold scored outcomes against the delivery-cost map into per-kind cost
 * cells. Total: an outcome with no join counts as unpriced; a joined cell
 * with no recorded figure counts as priced-but-unknown, never zero.
 */
export function summarizeProposalCosts(
  outcomes: readonly ProposalOutcome[],
  costs: ReadonlyMap<string, ProposalDeliveryCost>,
): ProposalCostReport {
  const kinds = new Map<string, KindAcc>();
  const report: ProposalCostReport = { priced: 0, unpriced: 0, acusKnown: 0, acusTotal: null, estUsdKnown: 0, estUsdTotal: null, kinds: [] };
  let acusSum = 0;
  let estSum = 0;
  for (const o of outcomes) {
    const k = kinds.get(o.proposalKind) ?? emptyKind(o.proposalKind);
    kinds.set(o.proposalKind, k);
    k.outcomes += 1;
    if (o.status === 'improved') { k.measured += 1; k.improved += 1; }
    else if (o.status === 'regressed') { k.measured += 1; k.regressed += 1; }
    else if (o.status === 'unchanged') { k.measured += 1; k.unchanged += 1; }
    else k.unknown += 1;
    const cost = costs.get(o.proposalId);
    if (cost === undefined) { report.unpriced += 1; continue; }
    report.priced += 1;
    k.priced += 1;
    if (cost.lane === 'cloud') {
      k.cloudPriced += 1;
      if (cost.estimatedCostUsd !== null) {
        k.estUsdKnown += 1;
        k.estUsdTotal += cost.estimatedCostUsd;
        estSum += cost.estimatedCostUsd;
        report.estUsdKnown += 1;
        if (o.status === 'improved') k.estUsdImproved += 1;
        else if (o.status === 'regressed') k.estUsdRegressed += 1;
      }
    } else {
      k.devinPriced += 1;
      if (cost.acus !== null) {
        k.acusKnown += 1;
        k.acusTotal += cost.acus;
        acusSum += cost.acus;
        report.acusKnown += 1;
        if (o.status === 'improved') k.acusImproved += 1;
        else if (o.status === 'regressed') k.acusRegressed += 1;
      }
    }
  }
  report.acusTotal = report.acusKnown > 0 ? acusSum : null;
  report.estUsdTotal = report.estUsdKnown > 0 ? estSum : null;
  report.kinds = [...kinds.values()]
    .map((k) => ({
      kind: k.kind,
      outcomes: k.outcomes,
      measured: k.measured,
      improved: k.improved,
      regressed: k.regressed,
      unchanged: k.unchanged,
      unknown: k.unknown,
      priced: k.priced,
      cloudPriced: k.cloudPriced,
      devinPriced: k.devinPriced,
      acusKnown: k.acusKnown,
      acusTotal: k.acusKnown > 0 ? k.acusTotal : null,
      acusImproved: k.acusImproved,
      acusRegressed: k.acusRegressed,
      acusPerNetImprovement: perNet(k.acusTotal, k.acusKnown, k.acusImproved, k.acusRegressed),
      estUsdKnown: k.estUsdKnown,
      estUsdTotal: k.estUsdKnown > 0 ? k.estUsdTotal : null,
      estUsdImproved: k.estUsdImproved,
      estUsdRegressed: k.estUsdRegressed,
      estUsdPerNetImprovement: perNet(k.estUsdTotal, k.estUsdKnown, k.estUsdImproved, k.estUsdRegressed),
    }))
    .sort((a, b) => b.priced - a.priced || a.kind.localeCompare(b.kind));
  return report;
}

/**
 * Attach each row's kind delivery-cost cell. `phm improve outcomes`
 * reports the backlog pick-order evidence (area-outcomes.ts
 * kindPickOrder — the signals cloud/backlog.ts's ordered() ranks on) and
 * the per-kind delivery-cost report (summarizeProposalCosts) side by
 * side, and both key on the same kindOf-normalized kind, but the report
 * left the reader to correlate the two lists by hand. This join makes
 * each pick-order row self-contained: `cost` is the kind's
 * ProposalKindCost cell, or null when the kind has no scored outcome at
 * all — an area-outcomes-only kind (merge/revert evidence with no
 * registered proposal) has no delivery-cost evidence, which stays
 * unknown rather than a zeroed cell.
 *
 * Cost remains evidence, never a ranking input: the join changes what
 * the report shows, not what ordered() picks — ranking and admission
 * still key on measured outcome leverage (docs/architecture/
 * context-and-self-improvement.md §4).
 */
export function joinKindCosts<T extends { kind: string }>(
  rows: readonly T[],
  report: ProposalCostReport,
): Array<T & { cost: ProposalKindCost | null }> {
  const byKind = new Map(report.kinds.map((k) => [k.kind, k]));
  return rows.map((row) => ({ ...row, cost: byKind.get(row.kind) ?? null }));
}
