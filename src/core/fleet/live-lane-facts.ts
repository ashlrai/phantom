/**
 * The one live lane reading the self-tick (autofill and gap hook) and `phm jobs gaps` share.
 * Same facts `phm pools` shows, with the local lane clamped to free memory.
 */
import type { LaneFacts } from './autofill-lanes.js';

export async function readLiveLaneFacts(runsDir: string): Promise<{ lanes: LaneFacts[]; openRows: number | null }> {
  const { getFleetLaneSnapshot } = await import('./lane-console.js');
  const snapshot = await getFleetLaneSnapshot();
  // Clamp only the local lane to available memory, retaining the shared lane eligibility facts.
  const { readLocalCapacity, clampLocalTarget, LOCAL_LANE } = await import('./local-capacity.js');
  const room = await readLocalCapacity({ runsDir });
  return {
    openRows: snapshot.starved.open_rows,
    lanes: snapshot.lanes.map(view => ({
      lane: view.lane, running: view.liveJobs ?? null,
      target: (view.lane === LOCAL_LANE ? clampLocalTarget(view.slotTarget ?? null, room) : view.slotTarget) ?? null,
      // The starved read's ready_rows is the market-resolved READY count —
      // the same rows the starved verdict counts. queueDepth is the
      // dispatcher's lane-column depth, which also counts rows whose
      // requirements or router-queue envelope resolved to another lane.
      queued: snapshot.starved.lanes[view.lane]?.ready_rows ?? null,
      held: view.hold?.held === true, remainingPct: view.credit.remainingPct, resetAt: view.credit.resetAt,
    })),
  };
}
