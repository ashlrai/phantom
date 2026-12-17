import { laneDrain, type RunsLane } from './runs-lanes-model.js';

/** A held lane, or one with queued work and no capacity at all, is worth raising to the leaders. */
export function laneNeedsTell(lane: RunsLane): boolean {
  if (lane.held) return true;
  return lane.queued > 0 && lane.target === 0 && laneDrain(lane).state === 'saturated';
}

/** Prefill for the Tell-the-fleet dialog from a stuck lane row. Only these fields, never paths or tokens. */
export function laneTellPrefill(lane: RunsLane): string {
  if (lane.held) {
    const reason = (lane.heldReason ?? '').replace(/\s+/g, ' ').trim().slice(0, 120).trim() || 'reason unknown';
    return `Re lane ${lane.lane}: held (${reason}), ${lane.running} / ${lane.target} running, ${lane.queued} queued. `;
  }
  return `Re lane ${lane.lane}: ${lane.queued} queued but target ${lane.target}, nothing can start. `;
}
