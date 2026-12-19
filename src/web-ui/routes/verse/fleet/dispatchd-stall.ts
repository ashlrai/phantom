import type { FleetRuns } from '../mobile/home-runs-model.js';

export interface DispatchStall {
  queued: number;
  openLanes: number;
  tickAgeMin: number;
}

function validCount(value: number | null): boolean {
  return value === null || (Number.isFinite(value) && value >= 0);
}

export function dispatchdStall(runs: Pick<FleetRuns, 'lastTick' | 'lanes'> | null, now: number): DispatchStall | null {
  if (typeof runs?.lastTick !== 'string' || !Array.isArray(runs.lanes)) return null;
  const age = now - Date.parse(runs.lastTick);
  if (!Number.isFinite(age) || age < 0 || age > 15 * 60_000) return null;

  let queued = 0;
  let openLanes = 0;
  for (const lane of runs.lanes) {
    // All running counts must be known and zero, including held lanes.
    if (!lane || lane.running !== 0 || typeof lane.held !== 'boolean'
      || !validCount(lane.target) || !validCount(lane.queued)) return null;
    if (!lane.held && lane.target !== null && lane.target > 0 && lane.queued !== null && lane.queued > 0) {
      queued += lane.queued;
      openLanes++;
    }
  }
  return openLanes > 0 && Number.isFinite(queued) ? { queued, openLanes, tickAgeMin: Math.floor(age / 60_000) } : null;
}

export function dispatchdStallLine(s: DispatchStall): string {
  return `Nothing running: ${s.queued} queued on ${s.openLanes} open lane${s.openLanes === 1 ? '' : 's'} · read ${s.tickAgeMin < 1 ? 'just now' : `${s.tickAgeMin} m ago`}`;
}

export function dispatchdStallPrefill(s: DispatchStall): string {
  return `Re dispatch: 0 running, ${s.queued} queued on ${s.openLanes} open lane${s.openLanes === 1 ? '' : 's'}, tick read ${s.tickAgeMin} m ago. `;
}
