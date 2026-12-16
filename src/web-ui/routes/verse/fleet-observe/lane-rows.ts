import type { ObserveLane } from './observe-model.js';

export interface LaneRow {
  lane: string;
  load: string;
  queued: number;
  state: 'held' | 'idle' | 'full' | 'ok';
  stateText: string;
  tone: 'danger' | 'warn' | undefined;
}

const stateOrder: Record<LaneRow['state'], number> = { held: 0, idle: 1, full: 2, ok: 2 };

function toRow({ lane, running, target, queued, held, heldReason }: ObserveLane): LaneRow {
  const load = `${running}/${target}`;
  if (held) {
    return { lane, load, queued, state: 'held', stateText: `held: ${heldReason ?? 'reason unknown'}`, tone: 'danger' };
  }
  if (running === 0 && running < target && queued > 0) {
    return { lane, load, queued, state: 'idle', stateText: `idle, ${queued} queued`, tone: 'warn' };
  }
  if (target > 0 && running >= target) {
    return { lane, load, queued, state: 'full', stateText: 'full', tone: undefined };
  }
  return { lane, load, queued, state: 'ok', stateText: 'ok', tone: undefined };
}

export function laneRows(lanes: readonly ObserveLane[]): LaneRow[] {
  return lanes
    .filter(({ target, running, queued, held }) => target !== 0 || running !== 0 || queued !== 0 || held)
    .map((lane) => ({ running: lane.running, row: toRow(lane) }))
    .sort((a, b) => stateOrder[a.row.state] - stateOrder[b.row.state]
      || b.running - a.running
      || a.row.lane.localeCompare(b.row.lane))
    .map(({ row }) => row);
}
