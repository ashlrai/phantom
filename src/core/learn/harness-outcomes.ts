/**
 * learn/harness-outcomes.ts — per harness version: what its dispatches became.
 *
 * A read-only projection of the fleet runtime journal. Dispatch rows carry the
 * harnessVersionId they ran with (fleet-runtime-journal.proposalHarnessIndex
 * reads the same field); landing rows say which proposals merged. Nothing is
 * written and nothing here can change what is in force.
 *
 * Unknown is null, never 0: a version with no priced dispatch has no median
 * cost, one with no merge has no time to merge. Rows from before the harness
 * was wired (harnessVersionId absent) prove nothing and are left out.
 */
import { readJournalSince, type FleetJournalRecord } from '../fleet/fleet-runtime-journal.js';
import type { HarnessOutcomeRowV1, HarnessOutcomesV1 } from './harness-types.js';

export const HARNESS_OUTCOMES_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Pure: journal rows (any order) → one row per harness version seen in the as-of window. */
export function projectHarnessOutcomes(
  rows: readonly FleetJournalRecord[], now: Date = new Date(), minimumDispatchAgeMs = 0,
): HarnessOutcomesV1 {
  const nowMs = now.getTime();
  const sinceMs = nowMs - HARNESS_OUTCOMES_WINDOW_DAYS * DAY_MS;

  type DispatchRow = Extract<FleetJournalRecord, { type: 'dispatch' }>;
  type DispatchEvent = { key: number; row: DispatchRow; at: number };
  type JournalEvent =
    | { type: 'dispatch'; at: number; order: number; dispatch: DispatchEvent }
    | { type: 'landing'; at: number; order: number; row: Extract<FleetJournalRecord, { type: 'landing' }> };

  const events: JournalEvent[] = [];
  const dispatches = new Map<number, DispatchEvent>();
  let nextDispatchKey = 0;
  rows.forEach((row, order) => {
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at > nowMs) return;
    if (row.type === 'dispatch') {
      if (!row.dispatched) return;
      const dispatch = { key: nextDispatchKey++, row, at };
      dispatches.set(dispatch.key, dispatch);
      events.push({ type: 'dispatch', at, order, dispatch });
    } else if (row.proposalId || (row.kind === 'revert' && row.revertsLandingId)) {
      events.push({ type: 'landing', at, order, row });
    }
  });
  events.sort((a, b) => a.at - b.at || a.order - b.order);

  // A revert names the merge landing it undoes through revertsLandingId; index
  // merge landings by landingId so the fold can resolve a revert back to the
  // proposal whose merge credit it clears (the same join the authority-ledger
  // retro feed makes). Merge landings carry their proposalId; reverts carry
  // none, so only merges are indexed.
  const landingProposal = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'landing' && event.row.kind === 'merge' && event.row.proposalId && event.row.landingId) {
      landingProposal.set(event.row.landingId, event.row.proposalId);
    }
  }

  // A merge is caused by the latest real dispatch before it. A revert clears
  // that outcome; a redispatch does not inherit a merge that preceded it.
  const latestDispatch = new Map<string, number>();
  const credited = new Map<string, { dispatchKey: number; mergedAt: number }>();
  for (const event of events) {
    if (event.type === 'dispatch') {
      if (event.dispatch.row.proposalId) latestDispatch.set(event.dispatch.row.proposalId, event.dispatch.key);
      continue;
    }
    if (event.row.kind === 'revert') {
      // Resolve through revertsLandingId to the undone merge's proposal; a row
      // carrying the proposal id directly still clears by it.
      const target = event.row.revertsLandingId
        ? landingProposal.get(event.row.revertsLandingId) ?? event.row.proposalId
        : event.row.proposalId;
      if (target) credited.delete(target);
      continue;
    }
    const proposalId = event.row.proposalId!;
    const dispatchKey = latestDispatch.get(proposalId);
    if (dispatchKey !== undefined) credited.set(proposalId, { dispatchKey, mergedAt: event.at });
  }

  const groups = new Map<string | null, { dispatches: number; merges: number; costs: number[]; mergeMs: number[] }>();
  const groupFor = (versionId: string | null) => {
    let g = groups.get(versionId);
    if (!g) groups.set(versionId, (g = { dispatches: 0, merges: 0, costs: [], mergeMs: [] }));
    return g;
  };
  const inWindow = (dispatch: DispatchEvent) => dispatch.at > sinceMs
    && dispatch.at <= nowMs - minimumDispatchAgeMs && dispatch.row.harnessVersionId !== undefined;

  for (const dispatch of dispatches.values()) {
    if (!inWindow(dispatch)) continue;
    const g = groupFor(dispatch.row.harnessVersionId!);
    g.dispatches += 1;
    // Zero spend means unmetered here, not free.
    if (typeof dispatch.row.spentUsd === 'number' && Number.isFinite(dispatch.row.spentUsd) && dispatch.row.spentUsd > 0) g.costs.push(dispatch.row.spentUsd);
  }
  for (const credit of credited.values()) {
    const dispatch = dispatches.get(credit.dispatchKey);
    if (!dispatch || !inWindow(dispatch)) continue;
    const g = groupFor(dispatch.row.harnessVersionId!);
    g.merges += 1;
    if (credit.mergedAt >= dispatch.at) g.mergeMs.push(credit.mergedAt - dispatch.at);
  }

  const out: HarnessOutcomeRowV1[] = [...groups].map(([versionId, g]) => ({
    versionId,
    dispatches: g.dispatches,
    merges: g.merges,
    mergeRate: g.dispatches > 0 ? g.merges / g.dispatches : null,
    medianCostUsd: median(g.costs),
    medianWallMs: median(g.mergeMs),
  }));
  // Baseline first, then by volume.
  out.sort((a, b) => (a.versionId === null ? -1 : b.versionId === null ? 1 : b.dispatches - a.dispatches));
  return { windowDays: HARNESS_OUTCOMES_WINDOW_DAYS, rows: out };
}

/** Reads the journal off the request path; an unreadable journal is an empty projection. */
export async function readHarnessOutcomes(
  now: Date = new Date(),
  read: typeof readJournalSince = readJournalSince,
  minimumDispatchAgeMs = 0,
): Promise<HarnessOutcomesV1> {
  const rows = await read(now.getTime() - HARNESS_OUTCOMES_WINDOW_DAYS * DAY_MS).catch(() => []);
  return projectHarnessOutcomes(rows, now, minimumDispatchAgeMs);
}
