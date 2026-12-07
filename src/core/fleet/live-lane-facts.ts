/**
 * The one live lane reading the self-tick (autofill and gap hook) and `phm jobs gaps` share.
 * Same facts `phm pools` shows, with the local lane clamped to free memory.
 */
import { join } from 'node:path';
import type { LaneFacts } from './autofill-lanes.js';

export async function readLiveLaneFacts(runsDir: string): Promise<{ lanes: LaneFacts[]; openRows: number | null }> {
  const { getFleetLaneSnapshot } = await import('./lane-console.js');
  // Scope the snapshot to the same runs dir the capacity clamp reads: without
  // queueDir it falls back to the ambient ASHLR_RUNS_DIR/home resolution, so a
  // caller passing a custom runs dir would fold this machine's ambient lane
  // facts together with the custom dir's capacity — two roots in one report.
  const snapshot = await getFleetLaneSnapshot({ queueDir: join(runsDir, 'queue') });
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
