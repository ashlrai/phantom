import { scrubSecrets } from '../../../../core/util/scrub-secrets.js';
import { laneDrain, type RunsLane } from './runs-lanes-model.js';

export function laneNeedsTell(lane: RunsLane): boolean {
  return lane.held || (lane.target === 0 && lane.queued > 0 && laneDrain(lane).state === 'saturated');
}

export function laneTellPrefill(lane: RunsLane): string {
  if (lane.held) {
    // Scrub paths, addresses, and credentials before truncating the reason.
    const reason = scrubSecrets(lane.heldReason ?? '')
      .replace(/\S*[/\\@]\S*/g, '[redacted]')
      .replace(/\s+/g, ' ').trim().slice(0, 120).trim() || 'reason unknown';
    return `Lane ${lane.lane} is held (${reason}) with ${lane.queued} queued, ${lane.running} of ${lane.target} running. Please re-route or confirm the hold.`;
  }
  return `Lane ${lane.lane} has ${lane.queued} queued and target ${lane.target}, so nothing launches. Please raise its target or move the work.`;
}
