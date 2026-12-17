import type { ObserveLane } from './observe-model.js';

/** Free slots a partly running, unheld lane leaves unused while work waits. Idle lanes (running 0) are lane-rows' job. */
export function starvedSlots({ running, target, queued, held }: ObserveLane): number {
  return !held && target > 0 && running > 0 && running < target && queued > 0 ? target - running : 0;
}

function slots(count: number): string {
  return `${count} free ${count === 1 ? 'slot' : 'slots'}`;
}

export function starvedText(lane: ObserveLane): string | null {
  const free = starvedSlots(lane);
  return free > 0 ? `${slots(free)} unused` : null;
}

export function laneStarveSummary(lanes: readonly ObserveLane[]): { count: number; text: string | null } {
  const starved = lanes
    .map((lane) => ({ lane, free: starvedSlots(lane) }))
    .filter(({ free }) => free > 0)
    .sort((a, b) => b.free - a.free || a.lane.lane.localeCompare(b.lane.lane));
  if (starved.length === 0) return { count: 0, text: null };
  const detail = starved.map(({ lane, free }) => `${lane.lane} (${free} free, ${lane.queued} queued)`).join(', ');
  return { count: starved.length, text: `${starved.length} ${starved.length === 1 ? 'lane' : 'lanes'} not filling free slots: ${detail}` };
}

export function laneStarveTellPrefill({ lane, running, target, queued }: ObserveLane): string {
  return `Lane ${lane} runs ${running} of ${target} with ${queued} queued and is not filling ${starvedSlots({ lane, running, target, queued, held: false, heldReason: null })} free slots. Please check why it is not launching.`;
}

export function laneStarveTellLabel({ lane }: ObserveLane): string {
  return `Tell the leaders about lane ${lane}`;
}
