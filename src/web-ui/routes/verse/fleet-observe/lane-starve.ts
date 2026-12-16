type LaneCapacity = { running: number; target: number; queued: number; held: boolean };

export type LaneStarve =
  | { kind: 'starved'; queued: number; free: number }
  | { kind: 'no-slots'; queued: number }
  | null;

export function laneStarve({ running, target, queued, held }: LaneCapacity): LaneStarve {
  if (held || [running, target, queued].some((count) => !Number.isFinite(count) || count < 0)) return null;
  if (queued === 0) return null;
  if (target === 0) return { kind: 'no-slots', queued };
  if (running < target) return { kind: 'starved', queued, free: target - running };
  return null;
}

export function laneStarveText(starve: LaneStarve): string | null {
  if (starve === null) return null;
  if (starve.kind === 'no-slots') return `${starve.queued} queued · no slots`;
  const { queued, free } = starve;
  return `${queued} queued · ${free} free slot${free === 1 ? '' : 's'} idle`;
}

export function starvedLaneCount(lanes: readonly LaneCapacity[]): number {
  return lanes.filter((lane) => laneStarve(lane)?.kind === 'starved').length;
}
