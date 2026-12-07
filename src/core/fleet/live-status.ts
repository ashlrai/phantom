import { STALE_STANDING_TICK_REASON, type FleetLiveSnapshotV1 } from './fleet-types.js';
import type { ResourceView } from '../fabric/resource-view.js';

/** Shared CLI/home projection. Unknown source readings stay unknown. */
export function projectLiveStatus(live: FleetLiveSnapshotV1, resources: ResourceView) {
  return {
    v: 1 as const, generatedAt: live.generatedAt, state: live.state, reason: live.stateReason,
    summary: live.summary,
    // A stale standing tick reports every lane as slots 0 with the
    // STALE_STANDING_TICK_REASON sentinel — a placeholder, not a measurement
    // (fleet-types.ts laneSlotsObserved). Read it as unknown capacity the way
    // the Fleet chips do; genuine offs (dark, stopped, paused) keep their 0.
    lanes: live.lanes.map(lane => ({
      ...lane,
      slots: lane.slots === 0 && lane.capReason === STALE_STANDING_TICK_REASON ? null : lane.slots,
    })),
    repos: live.repos,
    running: live.summary.building === null ? null : live.runs.filter(run =>
      run.endedAt === null && ['producing', 'verifying', 'judging', 'landing'].includes(run.phase)),
    merged: live.merged24h ?? null,
    blocked: live.blockedHolds === undefined || live.blockedHolds === null ? null : [
      ...live.blockedHolds,
      ...live.runs.filter(run => run.phase === 'parked').map(run => ({ repo: run.repo, reason: run.hold?.reason ?? run.title, until: run.hold?.nextEligibleAt ?? null })),
    ],
    spent: resources.pools.map(pool => ({ pool: pool.pool, pctUsed: pool.pctUsed, resetAt: pool.resetAt })),
  };
}
