/**
 * area-outcomes.ts — per-backlog-area merge/revert outcomes.
 *
 * cloud/backlog.ts orders the self-improvement backlog by measured metric
 * leverage (kindLeverage over improve/outcomes.jsonl), but that ledger only
 * ever sees proposals whose item declares a deterministic `metric` — a
 * small minority of discovered items. For every other area the leverage
 * map answers "unmeasured" forever, so the pick order cannot tell an area
 * whose PRs keep landing and holding from one whose fixes keep being
 * reverted. This fold supplies that missing signal from evidence that
 * already exists off-repo: the same checkout-free post-merge fold
 * observe-sync.ts runs on the scheduler tick
 * (outcomeObservationEvidence — merged task outcomes, fleet merge-state
 * landing records and the revert-outcomes journal), joined back to backlog
 * items through `backlogItemId`.
 *
 * One outcome per item: the newest task WITH resolved carrier evidence
 * decides, so a retry that is still in flight never erases the verdict of
 * the attempt before it, and a re-landed merge counts as held (the change
 * stands again), matching scoreOutcomes' re-land rule.
 *
 * The per-PR fold resolves merge/revert/re-land from task outcomes, fleet
 * merge state and the revert-outcomes scan journal — but a carrier PR
 * reverted through evidence those sources never saw still reads held:
 * the authority ledger's chain-verified `revert:landed` landing record
 * and the daemon's signed post-merge observations name standing reverts
 * the git-history scan cannot reach (a revert merged without a
 * recognizable body, a repo past the mirror cap, a scan not yet run).
 * Every sibling outcome consumer joins the full standing set
 * (improve/reverted.ts's revertedPrKeys — outcome ledger, cloud tasks,
 * scan journal, post-merge observations and the authority index), so
 * this fold consults the same set for carrier PRs whose own evidence
 * resolved a merge with no recorded revert or re-land. A recorded
 * re-land keeps the held verdict — the change stands again — and an
 * absent or empty set changes nothing.
 *
 * Honesty rules:
 *  - Read-only and bounded: the revert journal is read through
 *    readRevertOutcomeRecords (verified prefix, 'unreadable' contributes
 *    nothing — same rule observe-sync applies), fleet merge state
 *    through readFleetMergeState per superseded task, and the standing
 *    set through revertedPrKeys' own bounded reads — evaluated lazily,
 *    once per call, only when a merged carrier lacks a recorded verdict.
 *  - Fail-closed: any thrown read yields an empty map — no evidence, no
 *    reordering, never a stall; a thrown standing-set read contributes
 *    nothing rather than failing the fold's own evidence.
 *  - Unknown stays unknown: an item whose carrier PR has no merge or
 *    revert evidence contributes nothing; PRs still open or tasks without
 *    a PR are skipped, not counted as failures.
 *  - Areas, not items: cells key on kindOf(item.area), the same
 *    normalization the leverage map uses, so both signals group alike.
 */
import type { CloudIntakeMemo, CloudSupersededBy, CloudTaskPr, CloudTaskState } from '../cloud/types.js';
import { readFleetMergeState, type FleetMergeStateRead } from '../fleet/fleet-merge-state.js';
import { kindOf } from './outcomes.js';
import { prKey } from './lesson-trial.js';
import { outcomeObservationEvidence, type OutcomeObservationTask } from './observe-sync.js';
import { readRevertOutcomeRecords, type RevertLedgerRead } from './revert-ledger.js';
import { revertedPrKeys, type RevertOutcomeRecord } from './reverted.js';

/** Merge/revert outcome counts for one backlog area kind. */
export interface AreaOutcomeCell {
  /** Items whose newest resolved carrier PR merged and still stands (a re-land counts as held). */
  held: number;
  /** Items whose newest resolved carrier PR has a standing revert. */
  reverted: number;
}

/**
 * The slice of a delivery-lane task this fold reads. Every field is
 * optional so a narrowed claim view (cloud/backlog.ts BacklogClaimTask)
 * and both full task shapes (CloudTaskV1, DevinTaskV1) are accepted;
 * tasks missing repo/state/pr simply contribute no evidence.
 */
export interface AreaOutcomeTask {
  /** Backlog item this task worked; absent/null = not self-improvement work. */
  backlogItemId?: string | null;
  /** Task creation time; orders retries of the same item (newest resolved wins). An unparseable value leaves the task unordered — it contributes no verdict. */
  createdAt?: string;
  repo?: string;
  state?: CloudTaskState | 'blocked';
  pr?: CloudTaskPr | null;
  supersededBy?: CloudSupersededBy | null;
  intake?: CloudIntakeMemo | null;
  outcome?: { mergeSha?: unknown; revertedBy?: unknown } | null;
}

export interface BacklogAreaOutcomeDeps {
  /** Revert-outcomes journal read; defaults to readRevertOutcomeRecords. */
  reverts?: () => RevertLedgerRead;
  /** Fleet merge-state read by state key; defaults to readFleetMergeState. */
  fleetState?: (key: string) => FleetMergeStateRead;
  /**
   * Standing revert keys (`owner/repo#n`, lowercase repo) — the same set
   * every sibling outcome consumer joins; defaults to revertedPrKeys()'s
   * union of the outcome ledger, cloud tasks, the revert-outcomes scan,
   * the daemon's post-merge observations and the authority ledger.
   * Consulted lazily, once per call, only for a carrier PR whose own
   * evidence resolved a merge with no recorded revert or re-land; a
   * throwing read contributes an empty set, never a failed fold.
   */
  revertedKeys?: () => ReadonlySet<string>;
}

/**
 * Fold backlog-carrying tasks into per-area {held, reverted} cells. `items`
 * supplies the id → area join (pass the same list the ordering sees —
 * built-ins plus user items). Returns an empty map when no task carries
 * resolvable post-merge evidence.
 */
export function backlogAreaOutcomes(
  tasks: readonly AreaOutcomeTask[],
  items: readonly { id: string; area: string }[],
  deps: BacklogAreaOutcomeDeps = {},
): Map<string, AreaOutcomeCell> {
  const cells = new Map<string, AreaOutcomeCell>();
  const byId = new Map<string, { id: string; area: string }>();
  for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
  const byItem = new Map<string, AreaOutcomeTask[]>();
  for (const task of tasks) {
    const id = task.backlogItemId;
    if (typeof id !== 'string' || !byId.has(id)) continue;
    byItem.set(id, [...(byItem.get(id) ?? []), task]);
  }
  if (byItem.size === 0) return cells;

  // Only fully-identified tasks can carry carrier evidence; the rest are
  // skipped before the shared fold ever sees them.
  const observed: OutcomeObservationTask[] = [];
  for (const task of tasks) {
    if (typeof task.repo !== 'string' || task.repo === '' || task.state === undefined) continue;
    observed.push({
      repo: task.repo,
      state: task.state,
      pr: task.pr ?? null,
      supersededBy: task.supersededBy ?? null,
      intake: task.intake ?? null,
      outcome: task.outcome ?? null,
    });
  }

  let evidence: ReturnType<typeof outcomeObservationEvidence>;
  try {
    const revertRead = (deps.reverts ?? readRevertOutcomeRecords)();
    const fleetState = deps.fleetState ?? readFleetMergeState;
    // An unreadable revert journal contributes no journal evidence — the
    // same fail-closed rule observe-sync applies (its verified prefix can
    // be staler than the task fields it would override).
    const records: readonly RevertOutcomeRecord[] = revertRead.state === 'read' ? revertRead.records : [];
    evidence = outcomeObservationEvidence(observed, records, fleetState);
  } catch {
    return cells;
  }

  // The standing revert set is consulted lazily — the first carrier PR
  // whose own evidence resolved a merge with no recorded revert or
  // re-land pays for the one read, and every later candidate reuses it.
  // A throwing read contributes an empty set: the fold's own evidence
  // still stands, never a stalled ordering.
  let standing: ReadonlySet<string> | null = null;
  const standingReverts = (): ReadonlySet<string> => {
    if (standing === null) {
      try {
        standing = (deps.revertedKeys ?? (() => revertedPrKeys()))();
      } catch {
        standing = new Set<string>();
      }
    }
    return standing;
  };

  for (const [itemId, itemTasks] of byItem) {
    const kind = kindOf(byId.get(itemId)!.area);
    // The newest task with resolved carrier evidence is this item's
    // verdict; in-flight retries shadow nothing.
    let best: { at: number; reverted: boolean } | null = null;
    for (const task of itemTasks) {
      const carrier = task.supersededBy ?? null;
      const prNumber = carrier?.number ?? task.pr?.number;
      if (typeof task.repo !== 'string' || typeof prNumber !== 'number') continue;
      const key = prKey(task.repo, prNumber);
      const ev = evidence.get(key);
      if (!ev || (ev.mergeSha === null && ev.revertSha === null && ev.relandSha === null)) continue;
      const at = Date.parse(task.createdAt ?? '');
      // "Newest resolved wins" needs an orderable timestamp: NaN compares
      // false against every later task, so an undated task reaching `best`
      // first would shadow all dated evidence for the item. Same
      // fail-closed rule claimOf applies to unparseable updatedAt.
      if (!Number.isFinite(at)) continue;
      if (best !== null && !(at > best.at)) continue;
      // A merge the carrier's own evidence cannot call reverted or
      // re-landed may still stand in the shared revert set — the
      // authority ledger's chain-verified revert:landed or the daemon's
      // post-merge observation the scan journal and task fields never
      // saw. A recorded re-land keeps the held verdict.
      best = { at, reverted: ev.revertSha !== null || (ev.relandSha === null && standingReverts().has(key)) };
    }
    if (best === null) continue;
    const cell = cells.get(kind) ?? { held: 0, reverted: 0 };
    if (best.reverted) cell.reverted += 1;
    else cell.held += 1;
    cells.set(kind, cell);
  }
  return cells;
}

/** Standing reverts an unmeasured area needs before its pick order drops behind clean areas. */
export const AREA_REVERT_DEMOTE_MIN = 2;

/**
 * The backlog pick-order tier for one area — the single rule
 * cloud/backlog.ts ordered() applies and `phm improve outcomes` reports:
 * 0 = a measured-positive leverage record, 1 = unmeasured (ranked inside
 * the tier by held merges), 2 = a measured non-positive record or an
 * unmeasured area carrying standing reverts. `v` is the within-tier sort
 * weight ordered() compares (leverage, or held/reverted counts).
 */
export function areaPickTier(
  area: string,
  leverage: ReadonlyMap<string, number | null>,
  areaOutcomes: ReadonlyMap<string, AreaOutcomeCell>,
): { t: number; v: number } {
  const kind = kindOf(area);
  const v = leverage.get(kind) ?? null;
  if (v !== null) return v > 0 ? { t: 0, v } : { t: 2, v };
  const o = areaOutcomes.get(kind);
  if (o !== undefined && o.reverted >= AREA_REVERT_DEMOTE_MIN && o.reverted > o.held) {
    return { t: 2, v: -o.reverted };
  }
  return { t: 1, v: o?.held ?? 0 };
}

/** One area kind's pick-order evidence row — the signals ordered() ranks on, made visible. */
export interface KindPickOrder {
  /** Normalized area kind (kindOf of the backlog item's area, or the proposal kind). */
  kind: string;
  /** areaPickTier's tier: 0 proven-positive, 1 unmeasured, 2 non-positive or standing-reverted. */
  tier: 0 | 1 | 2;
  /** kindLeverage's realized metric leverage; null = no measured outcome (unknown, never 0). */
  leverage: number | null;
  /** Resolved post-merge merges still standing; null = no resolved carrier evidence. */
  held: number | null;
  /** Resolved post-merge standing reverts; null = no resolved carrier evidence. */
  reverted: number | null;
}

/**
 * Per-kind pick-order evidence for `phm improve outcomes`: the union of
 * kinds the metric ledger measured (kindLeverage keys) and kinds with
 * resolved merge/revert cells, each row carrying the tier ordered() would
 * assign it. Kinds with no evidence in either map have no row — absence
 * is unknown, not a zeroed cell. Ordering mirrors ordered(): tier, then
 * the tier's own sort weight descending, then kind name for determinism.
 */
export function kindPickOrder(
  leverage: ReadonlyMap<string, number | null>,
  areaOutcomes: ReadonlyMap<string, AreaOutcomeCell>,
): KindPickOrder[] {
  const kinds = new Set<string>([...leverage.keys(), ...areaOutcomes.keys()]);
  return [...kinds]
    .map((kind) => {
      const cell = areaOutcomes.get(kind);
      const { t, v } = areaPickTier(kind, leverage, areaOutcomes);
      return { kind, tier: t as 0 | 1 | 2, leverage: leverage.get(kind) ?? null,
        held: cell?.held ?? null, reverted: cell?.reverted ?? null, v };
    })
    .sort((a, b) => a.tier - b.tier || b.v - a.v || a.kind.localeCompare(b.kind))
    .map(({ v: _v, ...row }) => row);
}
